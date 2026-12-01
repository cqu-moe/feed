import {test,before,after,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';

let mf,db;
before(async()=>{
  const bundle=await build({stdin:{contents:`
    import {budgetLimit,reserveBudget} from './worker/utils.mjs';
    import {reservePages} from './worker/ocr-budget.mjs';
    let providerCalls=0;
    globalThis.fetch=async()=>{providerCalls++;return Response.json({success:true,data:{}})};
    export default {async fetch(request,env){
      const input=await request.json();
      try{
        if(input.kind==='scrape'){
          await reserveBudget(env,'ocr',budgetLimit(input.limit,100));
          await fetch('https://model.example.test/');
          return Response.json({providerCalls});
        }
        const result=input.kind==='pdf'
          ?await reservePages({...env,MAX_PDF_OCR_PAGES_PER_DAY:input.daily,MAX_PDF_OCR_PAGES_PER_MONTH:input.monthly},input.count)
          :await reserveBudget(env,input.kind,input.limit);
        return Response.json({result});
      }catch(error){return Response.json({error:error.message},{status:409});}
    }};`,resolveDir:process.cwd(),sourcefile:'usage-budget-fixture.mjs'},
    bundle:true,write:false,format:'esm',platform:'browser',external:['node:*']});
  mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0].text,
    compatibilityDate:'2026-10-11',compatibilityFlags:['nodejs_compat'],d1Databases:['DB']}));
  db=await mf.getD1Database('DB');
  for(const name of ['0001_feed.sql','0004_pdf_ocr.sql']){
    const sql=await readFile(`migrations/${name}`,'utf8');
    for(const statement of sql.split(/;\s*\n(?=CREATE|ALTER|PRAGMA|$)/).map(s=>s.trim()).filter(s=>s&&!/^PRAGMA\b/i.test(s)))await db.prepare(statement).run();
  }
});
after(async()=>{await mf?.dispose();});
beforeEach(async()=>{
  for(const table of ['usage','pdf_ocr_budget','pdf_ocr_usage'])await db.prepare(`DELETE FROM ${table}`).run();
});
const reserve=input=>mf.dispatchFetch('https://fixture.test/reserve',{method:'POST',body:JSON.stringify(input)});

test('uncapped CAPTCHA requests still count every concurrent reservation above old limits',async()=>{
  for(const kind of ['ocr']){
    const results=await Promise.all(Array.from({length:12},()=>reserve({kind,limit:0})));
    assert.ok(results.every(r=>r.ok));
    assert.equal((await db.prepare('SELECT used FROM usage WHERE kind=?').bind(kind).first()).used,12);
  }
});

test('finite request budgets stay atomic and invalid configuration cannot disable protection',async()=>{
  const results=await Promise.all(Array.from({length:8},()=>reserve({kind:'ocr',limit:3})));
  assert.equal(results.filter(r=>r.ok).length,3);
  for(const limit of [-1,1.5,null])assert.equal((await reserve({kind:'ocr',limit})).status,409);
  assert.equal((await db.prepare("SELECT used FROM usage WHERE kind='ocr'").first()).used,3);
});

test('uncapped PDF pages preserve day and month ledgers beyond previous allowances',async()=>{
  const results=await Promise.all(Array.from({length:4},()=>reserve({kind:'pdf',daily:0,monthly:0,count:20})));
  assert.ok(results.every(r=>r.ok));
  const row=await db.prepare('SELECT day_pages,month_pages FROM pdf_ocr_budget').first();
  assert.deepEqual(row,{day_pages:80,month_pages:80});
  const rows=(await db.prepare('SELECT reserved_pages FROM pdf_ocr_usage').all()).results;
  assert.equal(rows.length,2);
  assert.ok(rows.every(r=>r.reserved_pages===80));
});

test('disabling either PDF cap retains the other cap and keeps failed reservations out of usage',async()=>{
  for(const limits of [{daily:0,monthly:3},{daily:3,monthly:0}]){
    await db.prepare('DELETE FROM pdf_ocr_budget').run();
    await db.prepare('DELETE FROM pdf_ocr_usage').run();
    assert.equal((await reserve({kind:'pdf',...limits,count:2})).status,200);
    assert.equal((await reserve({kind:'pdf',...limits,count:2})).status,409);
    const rows=(await db.prepare('SELECT reserved_pages FROM pdf_ocr_usage').all()).results;
    assert.ok(rows.every(r=>r.reserved_pages===2));
  }
});

test('malformed environment limits never grant an unlimited paid request',async()=>{
  for(const limit of [' ','',false,'0x0','NaN',-1]){
    const response=await reserve({kind:'scrape',limit});
    assert.equal(response.status,409,`CAPTCHA limit ${JSON.stringify(limit)}`);
    assert.equal((await db.prepare('SELECT COUNT(*) count FROM usage').first()).count,0);
  }
  for(const limits of [{daily:' ',monthly:0},{daily:0,monthly:' '}]){
    assert.equal((await reserve({kind:'pdf',...limits,count:1})).status,409);
    assert.equal((await db.prepare('SELECT COUNT(*) count FROM pdf_ocr_budget').first()).count,0);
  }
  const response=await reserve({kind:'scrape',limit:'0'});
  assert.equal(response.status,200);
  assert.equal((await response.json()).providerCalls,1);
});

test('PDF reservation keeps strict per-field limits and rejects invalid values without writes',async()=>{
  for(const limits of [{daily:'100001',monthly:'1000001'},{daily:0,monthly:1000001},{daily:100001,monthly:0}]){
    assert.equal((await reserve({kind:'pdf',...limits,count:20})).status,200);
  }
  assert.deepEqual(await db.prepare('SELECT day_pages,month_pages FROM pdf_ocr_budget').first(),
    {day_pages:60,month_pages:60});
  for(const limits of [
    {daily:-1,monthly:0},{daily:'',monthly:0},{daily:' ',monthly:0},{daily:1.5,monthly:0},
    {daily:'0x0',monthly:0},{daily:'NaN',monthly:0},{daily:null,monthly:0},{daily:false,monthly:0},
    {daily:0,monthly:-1},{daily:0,monthly:''},{daily:0,monthly:' '},{daily:0,monthly:1.5},
    {daily:0,monthly:'0x0'},{daily:0,monthly:'NaN'},{daily:0,monthly:null},{daily:0,monthly:false},
  ]){
    const before=await db.prepare('SELECT day_pages,month_pages FROM pdf_ocr_budget').first();
    const usageBefore=await db.prepare('SELECT COALESCE(SUM(reserved_pages),0) AS total FROM pdf_ocr_usage').first();
    const response=await reserve({kind:'pdf',...limits,count:20});
    assert.equal(response.status,409,`PDF limits ${JSON.stringify(limits)}`);
    assert.equal((await response.json()).error,'Invalid budget configuration');
    assert.deepEqual(await db.prepare('SELECT day_pages,month_pages FROM pdf_ocr_budget').first(),before);
    assert.deepEqual(await db.prepare('SELECT COALESCE(SUM(reserved_pages),0) AS total FROM pdf_ocr_usage').first(),usageBefore);
  }
  for(const limits of [{daily:0,monthly:0},{daily:'0',monthly:'0'},{daily:100001,monthly:1000001}]){
    assert.equal((await reserve({kind:'pdf',...limits,count:1})).status,200);
  }
  const response=await reserve({kind:'pdf',daily:100001,monthly:1000001,count:0});
  assert.equal(response.status,409);
  assert.equal((await response.json()).error,'Invalid OCR budget');
  const exhausted=await reserve({kind:'pdf',daily:100001,monthly:1000001,count:100000});
  assert.equal(exhausted.status,409);
  assert.equal((await exhausted.json()).error,'PDF OCR budget exhausted');
});

test('PDF reservation applies the shared defaults when variables are absent',async()=>{
  assert.equal((await reserve({kind:'pdf',count:50})).status,200);
  const response=await reserve({kind:'pdf',count:1});
  assert.equal(response.status,409);
  assert.equal((await response.json()).error,'PDF OCR budget exhausted');
});

test('a failed usage write rolls back the page reservation and the same page can be retried',async()=>{
  await db.prepare(`CREATE TRIGGER fail_pdf_ocr_usage BEFORE INSERT ON pdf_ocr_usage WHEN length(NEW.period)=7
    BEGIN SELECT RAISE(ABORT,'injected usage write failure'); END`).run();
  const failed=await reserve({kind:'pdf',daily:1,monthly:1,count:1});
  assert.equal(failed.status,409);
  assert.match((await failed.json()).error,/injected usage write failure/);
  assert.deepEqual(await db.prepare('SELECT COUNT(*) AS count FROM pdf_ocr_budget').first(),{count:0});
  assert.deepEqual(await db.prepare('SELECT COUNT(*) AS count FROM pdf_ocr_usage').first(),{count:0});

  await db.prepare('DROP TRIGGER fail_pdf_ocr_usage').run();
  const retried=await reserve({kind:'pdf',daily:1,monthly:1,count:1});
  assert.equal(retried.status,200,await retried.clone().text());
  assert.deepEqual(await db.prepare('SELECT day_pages,month_pages FROM pdf_ocr_budget').first(),{day_pages:1,month_pages:1});
  const rows=(await db.prepare('SELECT period,reserved_pages FROM pdf_ocr_usage ORDER BY period').all()).results;
  assert.deepEqual(rows.map(row=>row.reserved_pages),[1,1]);
});

test('a rejected reservation in a new period leaves the fresh counters and usage untouched',async()=>{
  await db.prepare(`INSERT INTO pdf_ocr_budget(id,day,month,day_pages,month_pages) VALUES (1,'2000-01-01','2000-01',9,9)`).run();
  await db.prepare(`INSERT INTO pdf_ocr_usage(period,reserved_pages,processed_pages) VALUES ('2000-01-01',9,9),('2000-01',9,9)`).run();
  const rejected=await reserve({kind:'pdf',daily:0,monthly:1,count:2});
  assert.equal(rejected.status,409);
  assert.equal((await rejected.json()).error,'PDF OCR budget exhausted');
  const budget=await db.prepare('SELECT day,month,day_pages,month_pages FROM pdf_ocr_budget').first();
  assert.equal(budget.day,'2000-01-01');
  assert.equal(budget.month,'2000-01');
  assert.equal(budget.day_pages,9);
  assert.equal(budget.month_pages,9);
  const usage=(await db.prepare('SELECT period,reserved_pages FROM pdf_ocr_usage ORDER BY period').all()).results;
  assert.deepEqual(usage.map(row=>[row.period,row.reserved_pages]),[['2000-01',9],['2000-01-01',9]]);
});

test('an exhausted period records neither the rejected page nor any usage',async()=>{
  assert.equal((await reserve({kind:'pdf',daily:1,monthly:0,count:1})).status,200);
  const rejected=await reserve({kind:'pdf',daily:1,monthly:0,count:1});
  assert.equal(rejected.status,409);
  assert.equal((await rejected.json()).error,'PDF OCR budget exhausted');
  assert.deepEqual(await db.prepare('SELECT day_pages,month_pages FROM pdf_ocr_budget').first(),{day_pages:1,month_pages:1});
  const usage=(await db.prepare('SELECT reserved_pages FROM pdf_ocr_usage').all()).results;
  assert.deepEqual(usage.map(row=>row.reserved_pages),[1,1]);
});
