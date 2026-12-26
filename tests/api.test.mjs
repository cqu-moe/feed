import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {serveObject} from '../worker/storage.mjs';

let mf,db,bucket;
const id='1234567890abcdef12345678',second='abcdef1234567890abcdef12';
before(async()=>{
  const bundle=await build({stdin:{contents:"import {apiRoute} from './worker/api.mjs'; export default {fetch:apiRoute};",resolveDir:process.cwd()},bundle:true,write:false,format:'esm',platform:'browser',external:['node:buffer','cloudflare:workers'],target:'es2022'});
  mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:bundle.outputFiles[0].text,compatibilityDate:'2026-10-11',compatibilityFlags:['nodejs_compat'],d1Databases:['DB'],r2Buckets:['ARCHIVE']}));
  db=await mf.getD1Database('DB');bucket=await mf.getR2Bucket('ARCHIVE');
  const sql=await readFile('migrations/0001_feed.sql','utf8');
  for(const statement of sql.split(/;\s*\n(?=CREATE|PRAGMA|$)/).filter(x=>x.trim()))await db.prepare(statement).run();
  const ocrSql=await readFile('migrations/0004_pdf_ocr.sql','utf8');
  for(const statement of ocrSql.split(';').filter(x=>x.trim()))await db.prepare(statement).run();
  await db.prepare("INSERT INTO sources(id,name,url) VALUES ('jwc','教务处','https://jwc.cqu.edu.cn/'),('civil','土木学院','https://civil.cqu.edu.cn/')").run();
  await db.prepare("INSERT INTO articles(id,source_id,url,title,published_at,discovered_at,body_text,snapshot_key) VALUES (?,'jwc','https://jwc.cqu.edu.cn/info/1/1.htm','关于优异生申请通知','2026-10-01','2026-10-11','请提交奖学金材料，比例100%。','snapshot')").bind(id).run();
  await db.prepare("INSERT INTO articles(id,source_id,url,title,published_at,discovered_at,body_text) VALUES (?,'civil','https://civil.cqu.edu.cn/info/1/2.htm','研究生奖学金','2026-10-02','2026-10-11','报名材料')").bind(second).run();
  await db.prepare("INSERT INTO attachments(id,article_id,name,original_url,filename,object_key,bytes,content_type,status,role) VALUES ('file',?,'通知正文.pdf','https://jwc.cqu.edu.cn/file.pdf','attachment-1.pdf','pdf',17,'application/pdf','complete','body-pdf')").bind(id).run();
  await bucket.put('pdf','%PDF-1.7\nexample!',{httpMetadata:{contentType:'application/pdf'}});
  await bucket.put('snapshot',`<html><head><meta http-equiv="refresh" content="0;url=/auth/logout"><script>alert(1)</script></head><body onload="alert(2)"><form action="/submit"><h1>通知正文</h1><iframe data-feed-pdf="attachment-1.pdf" src="https://school/old.pdf" srcdoc="evil" sandbox="allow-popups allow-top-navigation-by-user-activation" width="700"></iframe><iframe src="/auth/login"></iframe><a href="javascript:alert(3)" onclick="evil()">bad</a></form></body></html>`);
});
after(async()=>{await mf?.dispose();});
test('full protected files take one R2 read, while ranges and HEAD retain metadata checks',async()=>{
  const calls=[];
  const metadata={size:5,httpEtag:'"test-etag"',httpMetadata:{contentType:'application/pdf'}};
  const env={ARCHIVE:{
    async head(){calls.push('head');return metadata;},
    async get(key,options){calls.push(options?.range??'get');return {...metadata,body:options?.range?'PDF':'%PDF-'};},
  }};
  const read=init=>serveObject(new Request('https://feed.test/api/files/example',init),env,'file');
  const full=await read();
  assert.equal(await full.text(),'%PDF-');
  assert.equal(full.headers.get('cache-control'),'private, no-store');
  assert.deepEqual(calls.splice(0),['get']);
  const range=await read({headers:{Range:'bytes=1-3'}});
  assert.equal(range.status,206);
  assert.equal(await range.text(),'PDF');
  assert.deepEqual(calls.splice(0),['head',{offset:1,length:3}]);
  assert.equal((await read({method:'HEAD'})).body,null);
  assert.deepEqual(calls,['head']);
});
test('Chinese title/body search, source filtering and literal short queries',async()=>{
  for(const [query,source,expected] of [['优异生','',[id]],['材料','jwc',[id]],['奖学金','',[second,id]],['%','',[id]],["\" OR 1=1 --",'',[]]]){
    const r=await mf.dispatchFetch('https://feed.test/api/articles?'+new URLSearchParams({q:query,source}));
    assert.equal(r.status,200);const result=await r.json();assert.deepEqual(result.articles.map(a=>a.id),expected);assert.equal(result.total,expected.length);
  }
});
test('legacy list keeps page clamping, search routing and filter error order',async()=>{
  const list=async params=>{
    const response=await mf.dispatchFetch('https://feed.test/api/articles?'+new URLSearchParams(params));
    return {status:response.status,...await response.json()};
  };
  for(const [page,expected] of [['0',1],['-1',1],['2.9',2],['garbage',1],['501',500],['',1]]){
    const result=await list({page});
    assert.equal(result.page,expected);
    assert.equal(result.pageSize,20);
  }
  const invalid=await list({from:'2026-13-01'});
  assert.equal(invalid.status,400);assert.equal(invalid.error,'发布日期范围无效');
  const unknown=await list({source:'missing'});
  assert.equal(unknown.status,400);assert.equal(unknown.error,'未知来源');
  const mismatch=await list({site:'jwc',source:'civil'});
  assert.equal(mismatch.status,400);assert.equal(mismatch.error,'部门与栏目不匹配');
  // Long queries are truncated to 100 code points before the 3+ character FTS branch runs.
  assert.equal((await list({q:'优'.repeat(99)+'异'})).total,0);
  assert.equal((await list({q:'优'.repeat(100)})).total,0);
  assert.equal((await list({q:'优'.repeat(101)+'异生'})).status,200);
  assert.equal((await list({q:'   '})).total,2);
});
test('legacy list treats repeated sources as any-of across sites with dates and pagination intact',async()=>{
  const list=async query=>{
    const response=await mf.dispatchFetch('https://feed.test/api/articles?'+query);
    return {status:response.status,...await response.json()};
  };
  const both=await list('source=jwc&source=civil&source=jwc');
  assert.equal(both.status,200);assert.equal(both.total,2);
  assert.deepEqual(both.articles.map(row=>row.id),[second,id]);
  const dated=await list('source=jwc&source=civil&from=2026-10-02');
  assert.equal(dated.total,1);assert.deepEqual(dated.articles.map(row=>row.id),[second]);
  const empty=await list('source=jwc&source=');
  assert.equal(empty.total,1);assert.deepEqual(empty.articles.map(row=>row.id),[id]);
  const secondPage=await list('source=jwc&source=civil&page=2');
  assert.equal(secondPage.page,2);assert.equal(secondPage.total,2);assert.deepEqual(secondPage.articles,[]);
  const unknown=await list('source=jwc&source=missing');
  assert.equal(unknown.status,400);assert.equal(unknown.error,'未知来源');
  const mismatch=await list('site=7fd03676e5751e9b6dd95ecb&source=jwc&source=civil');
  assert.equal(mismatch.status,400);assert.equal(mismatch.error,'部门与栏目不匹配');
});
test('legacy list falls back to article_search for long queries and to LIKE for short ones',async()=>{
  const list=async q=>{
    const response=await mf.dispatchFetch('https://feed.test/api/articles?'+new URLSearchParams({q}));
    return response.json();
  };
  // A 3+ character query uses FTS MATCH over title and body_text.
  assert.deepEqual((await list('优异生申请')).articles.map(row=>row.id),[id]);
  assert.deepEqual((await list('研究生奖学金')).articles.map(row=>row.id),[second]);
  // A short query uses LIKE over title and body_text, including literal % and _.
  assert.deepEqual((await list('材料')).articles.map(row=>row.id),[second,id]);
});
test('PDF content supports bounded ranges, suffixes, HEAD and 416',async()=>{
  const path=`https://feed.test/api/files/${id}/attachment-1.pdf`;
  const r=await mf.dispatchFetch(path,{headers:{Range:'bytes=0-4'}});
  assert.equal(r.status,206);assert.equal(await r.text(),'%PDF-');assert.equal(r.headers.get('content-range'),'bytes 0-4/17');
  const suffix=await mf.dispatchFetch(path,{headers:{Range:'bytes=-4'}});assert.equal(await suffix.text(),'ple!');
  const head=await mf.dispatchFetch(path,{method:'HEAD'});assert.equal(head.headers.get('content-length'),'17');assert.equal(await head.text(),'');
  assert.equal((await mf.dispatchFetch(path,{headers:{Range:'bytes=20-25'}})).status,416);
});
test('legacy detail preserves body-pdf and serves its exact saved bytes',async()=>{
  const r=await mf.dispatchFetch(`https://feed.test/api/articles/${id}`);
  assert.equal(r.status,200);
  const result=await r.json();
  assert.equal(result.attachments.length,1);
  assert.deepEqual(
    result.attachments.map(({name,filename,role,url,downloadUrl})=>({name,filename,role,url,downloadUrl})),
    [{name:'通知正文.pdf',filename:'attachment-1.pdf',role:'body-pdf',url:`/api/files/${id}/attachment-1.pdf`,downloadUrl:`/api/files/${id}/attachment-1.pdf?download=1`}]
  );
  const file=await mf.dispatchFetch(`https://feed.test/api/files/${id}/attachment-1.pdf`);
  assert.equal(file.status,200);
  assert.equal(file.headers.get('content-type'),'application/pdf');
  assert.equal(await file.text(),'%PDF-1.7\nexample!');
});
test('Snapshot preserves saved PDF frame and removes executable source content',async()=>{
  const r=await mf.dispatchFetch(`https://feed.test/api/snapshots/${id}`,{method:'GET'}),html=await r.text();
  assert.equal(r.status,200,html);assert.ok(html.includes(`/reader/${id}/attachment-1.pdf`),html);assert.ok(html.includes('width="700"'));
  assert.doesNotMatch(html,/<script|onload=|onclick=|srcdoc=|sandbox=|http-equiv|src="\/auth|javascript:/i);
  assert.match(r.headers.get('content-security-policy'),/script-src 'none'/);
  assert.match(html, /通知正文/);assert.doesNotMatch(html, /<form/i);
});

test('detail restores tables from its archived HTML without dropping surrounding prose',async()=>{
  const body='说明\n\n学院\n\n姓名\n\nA&B\n\n甲\n\n乙\n\n结束。';
  const key='saved-roster';
  await db.prepare('UPDATE articles SET body_text=?,snapshot_key=? WHERE id=?').bind(body,key,second).run();
  await bucket.put(key,'<nav><table><tr><td>栏目</td></tr></table></nav><article><p>说明</p><table><tr><th>学院</th><th>姓名</th></tr><tr><td rowspan="2">A&amp;B</td><td>甲</td></tr><tr><td>乙</td></tr></table><p>结束。</p></article>');
  const {article}=await (await mf.dispatchFetch('https://feed.test/api/articles/'+second)).json();
  assert.equal(article.readingTables?.length,1);
  const [table]=article.readingTables;
  assert.deepEqual(table.rows.map(row=>row.map(cell=>cell.text)),[['学院','姓名'],['A&B','甲'],['乙']]);
  assert.equal(table.rows[0][1].header,true);
  assert.equal(table.rows[1][0].rowSpan,2);
  assert.equal(body.slice(0,table.start).trim(),'说明');
  assert.equal(body.slice(table.end).trim(),'结束。');
});
