import {test} from 'node:test';
import assert from 'node:assert/strict';
import {searchFixture,seedSources,notice,site} from './helpers/bailian-fixture.mjs';
import {buildSearchTags} from '../worker/bailian-filters.mjs';
import {mergeRankedHits} from '../worker/bailian-search.mjs';
import {relatedCandidateLimit} from '../worker/article-read-queries.mjs';

test('all batches share one ranked candidate window and keep the first nonblank fragment per file',()=>{
  const batch=prefix=>Array.from({length:100},(_,i)=>({fileId:prefix+i,content:prefix+i}));
  const left=batch('a'),right=batch('b');
  right[0].fileId=left[0].fileId;
  const hits=mergeRankedHits([left,right]);
  assert.equal(hits.size,100);
  assert.deepEqual([...hits.values()].slice(0,5),[left[0],left[1],right[1],left[2],right[2]]);
  assert.equal([...hits.values()].at(-1),left[50]);
});

test('blank fragments do not reserve a file or a rank in the candidate window',()=>{
  const blank={fileId:'a',content:' \n\t'};
  const first={fileId:'b',content:'第一条有效通知'};
  const later={fileId:'a',content:'补考报名通知'};
  const hits=mergeRankedHits([[blank,later],[first,{fileId:'c',content:''}]]);
  assert.deepEqual([...hits.values()],[first,later]);
});

test('PDF evidence reads overlap within a bound, preserving title priority, provider rank and exact page links',async t=>{
  const ids=['a','f','c','d','b','e'].map(letter=>letter.repeat(24));
  const nodes=[ids[0],...ids].map(id=>({metadata:{doc_id:id,content:'申请奖学金'}}));
  const f=await searchFixture(t,`import {apiRoute} from './worker/api.mjs';
    export default {async fetch(req,env){
      let active=0,peak=0,reads=0;
      const ARCHIVE={async get(key){
        reads++;
        peak=Math.max(peak,++active);
        try{
          await new Promise(resolve=>setTimeout(resolve,key.startsWith('a')?30:10));
          return await env.ARCHIVE.get(key);
        }finally{active--;}
      }};
      const response=await apiRoute(req,{...env,ARCHIVE});
      return Response.json({peak,reads,...await response.json()});
    }};`,{outbound:()=>Response.json({success:true,status:'SUCCESS',data:{nodes}})});
  await seedSources(f.db);
  for(const [i,id] of ids.entries()){
    await notice(f.db,id,id===ids.at(-1)?'奖学金通知':'通知'+i,'详见附件','2026-02-01');
    await f.bucket.put(id,JSON.stringify([{number:i+1,text:'申请奖学金'}]));
  }
  await f.db.prepare('UPDATE bailian_notices SET projected=generation').run();
  await f.db.prepare(`INSERT INTO bailian_files(id,article_id,generation,slot,label,fingerprint,file_id,state,filename,evidence_key)
    SELECT article_id,article_id,generation,'pdf','附件','test',article_id,'ready','attachment-1.pdf',article_id FROM bailian_notices`).run();
  const {peak,reads,articles}=await (await f.fetch('/api/articles?q=奖学金')).json();
  assert.equal(peak,4);
  assert.equal(reads,6);
  const links=ids.map((id,i)=>'/reader/'+id+'/attachment-1.pdf?page='+(i+1));
  assert.deepEqual(articles.map(row=>row.match.href),[links.at(-1),...links.slice(0,-1)]);
});

async function indexNoticeBodies(db){
  await db.prepare('UPDATE bailian_notices SET projected=generation').run();
  await db.prepare(`INSERT INTO bailian_files(id,article_id,generation,slot,label,fingerprint,file_id,state)
    SELECT article_id,article_id,generation,'body','正文','test',article_id,'ready' FROM bailian_notices`).run();
}

test('adding a 32nd site cannot push an eligible notice out of the remote candidate window',async t=>{
  const day='2026-12-01',requests=[],starts=[];
  const sources=Array.from({length:33},(_,i)=>({
    siteId:String(100+i).padStart(24,'0'),sourceId:'src'+i,
  }));
  const ranked=[];
  let failLastBatch=false;
  const f=await searchFixture(t,`import {apiRoute} from './worker/api.mjs';
    export default {fetch(req,env){return apiRoute(req,env)}};`,{outbound:async req=>{
    assert.ok(req.url.endsWith('/knowledge/search'));
    starts.push(performance.now());
    const groups=(await req.json()).kb_search_configs[0].search_filters;
    requests.push(groups);
    const matches=ranked.filter(row=>groups.every(group=>group.tags.some(tag=>row.tags.includes(tag))));
    if(failLastBatch&&matches.some(row=>row.id===last))return new Response(null,{status:503});
    const nodes=matches.slice(0,relatedCandidateLimit).map(row=>({metadata:{doc_id:row.id,content:'补考通知'}}));
    if(nodes.length)nodes.unshift({metadata:{doc_id:nodes[0].metadata.doc_id,content:'  '}});
    return Response.json({success:true,status:'SUCCESS',data:{nodes}});
  }});
  const db=f.db;
  await db.batch(sources.flatMap(({siteId,sourceId})=>[
    db.prepare('INSERT INTO sites(id,name,origin,enabled,created_at,updated_at) VALUES (?,?,?,1,0,0)')
      .bind(siteId,sourceId,'https://'+sourceId+'.test'),
    db.prepare('INSERT INTO sources(id,site_id,name,url) VALUES (?,?,?,?)')
      .bind(sourceId,siteId,sourceId,'https://'+sourceId+'.test/'),
  ]));
  async function index(letter,title,...members){
    const id=letter.repeat(24);
    await db.prepare(`INSERT INTO articles(id,source_id,url,title,published_at,discovered_at,status,body_text)
      VALUES (?,?,?,?,?,?,'complete','补考通知')`).bind(id,members[0].sourceId,'https://school.test/'+id,title,day,day).run();
    for(const member of members.slice(1)){
      await db.prepare(`INSERT INTO article_sources(article_id,source_id,first_seen_at,last_seen_at,discovery_class,date_precision,source_timezone)
        VALUES (?,?,0,0,'migrated','day','Asia/Shanghai')`).bind(id,member.sourceId).run();
    }
    ranked.push({id,tags:await buildSearchTags(members,day)});
    return id;
  }
  // A popular, unselected column fills the entire unfiltered top K with fragments.
  const noise={id:'unselected',tags:await buildSearchTags([sources[32]],day)};
  ranked.push(...Array(relatedCandidateLimit).fill(noise));
  const first=await index('a','关于开展出国交流项目的通知',sources[0]);
  const second=await index('b','关于课程安排的通知',sources[1]);
  const last=await index('c','关于开展本科生学生证补办工作的通知',sources[31]);
  const shared=await index('d','关于考试安排的通知',sources[0],sources[31]);
  await indexNoticeBodies(db);
  const params=new URLSearchParams({q:'补考',from:day,to:day});
  for(const s of sources.slice(0,31))params.append('source',s.sourceId);
  const query=async()=>f.fetch('/api/articles?'+params);
  const ids=async()=>(await (await query()).json()).articles.map(row=>row.id);
  assert.deepEqual(await ids(),[first,second,shared]);
  assert.equal(requests.length,1);
  params.append('source',sources[31].sourceId);
  assert.deepEqual(await ids(),[first,last,second,shared],'merge by local rank and deduplicate shared notices');
  assert.deepEqual(requests.slice(1).map(groups=>groups[0].tags.length),[31,1]);
  // Measured at the local HTTP boundary, allowing for transport jitter.
  assert.ok(starts[2]-starts[1]>=900,'the same user search must pace requests for the 1 QPS tier');
  for(const groups of requests)assert.deepEqual(groups[1].tags,requests[0][1].tags);
  params.set('q','学生证补办');
  assert.deepEqual(await ids(),[last,first,second,shared],'a title hit in the second batch leads without losing semantic results');
  failLastBatch=true;
  assert.equal((await query()).status,503,'a failed batch must not silently return a partial page');
  params.delete('q');
  const before=requests.length;
  assert.equal((await (await query()).json()).total,4);
  assert.equal(requests.length,before,'browsing does not call the provider');
});

test('visible title matches are promoted before truncation and ties keep retrieval order',async t=>{
  const titles=[...Array(20).fill('交流项目'), 'ＣＱＵ 学籍办理', 'CQU学籍管理'];
  const ids=titles.map((_,i)=>i.toString(16).padStart(24,'0'));
  const nodes=ids.map(id=>({metadata:{doc_id:id,content:'申请流程'}}));
  const f=await searchFixture(t,`import {apiRoute} from './worker/api.mjs';
    export default {fetch(req,env){return apiRoute(req,env)}};`,{outbound:async()=>
    Response.json({success:true,status:'SUCCESS',data:{nodes}})});
  await seedSources(f.db);
  for(const [i,title] of titles.entries())await notice(f.db,ids[i],title,'申请流程','2026-12-01');
  await indexNoticeBodies(f.db);
  const res=await f.fetch('/api/articles?'+new URLSearchParams({q:'cqu 学籍'}));
  const {articles}=await res.json();
  assert.deepEqual(articles.map(row=>row.id),[...ids.slice(20),...ids.slice(0,18)]);
});

test('HTTP upload, file-level import and ranked Chinese searches round-trip through D1 and R2',async t=>{
  const files=new Map(),queries=[];let serial=0,fail=false,providerChunk=null;
  const pass=data=>Response.json({code:'Success',status:200,status_code:200,data});
  async function remote(req){
    const u=new URL(req.url),body=req.method==='POST'?await req.json():{};
    if(u.pathname.endsWith('/applyFileUploadLease')){
      const id='file-'+(++serial);files.set(id,{text:null});
      return pass({type:'OSS.PreSignedUrl',leaseId:id,param:{method:'PUT',headers:{},url:'https://example.oss-cn-beijing.aliyuncs.com/'+id}});
    }
    if(req.method==='PUT'){files.get(u.pathname.slice(1)).text=await req.text();return new Response(null,{status:200});}
    if(u.pathname.endsWith('/addFile')){files.get(body.leaseId).tags=body.tags;return pass({fileId:body.leaseId});}
    if(u.pathname.endsWith('/job/create'))return pass({ingestionId:body.docIds[0]});
    if(u.pathname.endsWith('/index_job/status'))return pass({ingestion_status:'COMPLETED',total_count:1,rows:[{doc_id:u.searchParams.get('job_id'),status:'FINISH'}]});
    if(u.pathname.endsWith('/knowledge/search')){
      queries.push(body);
      if(fail)return new Response(null,{status:503});
      const nodes=[{metadata:{doc_id:'obsolete',content:'过期内容'}}];
      for(const [id,f] of [...files].sort((a,b)=>Number(b[1].text.includes('380 元'))-Number(a[1].text.includes('380 元')))){
        const text=providerChunk&&f.text.includes('380 元')?providerChunk:f.text.split('\n').at(-1);
        const boundary=f.text.includes('边界样例');
        if(body.query==='无匹配'||boundary!==(body.query==='边界召回'))continue;
        nodes.push({metadata:{doc_id:id,content:text,doc_url:'https://provider.test/private'}});
        nodes.push({metadata:{doc_id:id,content:text}});
      }
      return Response.json({code:'Success',success:true,status:'SUCCESS',data:{nodes}});
    }
    throw new Error('Unexpected remote request '+u.pathname);
  }
  const f=await searchFixture(t,`import {apiRoute} from './worker/api.mjs';import {runBailianSync} from './worker/bailian-sync.mjs';
    export default {async fetch(req,env){if(new URL(req.url).pathname==='/tick')return Response.json(await runBailianSync(env));return apiRoute(req,env);}};`,{outbound:remote});
  const a='a'.repeat(24),b='b'.repeat(24);
  await seedSources(f.db);
  await f.db.batch(Array.from({length:31},(_,i)=>f.db.prepare("INSERT INTO sources(id,site_id,name,url) VALUES (?,?,?,?)")
    .bind('extra-'+i,site,'边界栏目 '+i,'https://school.test/extra-'+i)));
  await notice(f.db,a,'补考申请','详见附件','2026-02-01');
  await notice(f.db,b,'缓考办法','另一篇通知规定了不同的申请条件','2026-02-02');
  const excludedArticle='c'.repeat(24),memberArticle='d'.repeat(24);
  for(const [id,title,day] of [[excludedArticle,'边界召回未选通知','2026-01-15'],[memberArticle,'边界召回多成员通知','2026-01-16']]){
    await f.db.prepare(`INSERT INTO articles(id,source_id,url,title,published_at,discovered_at,status,body_text,excerpt)
      VALUES (?,'extra-30',?,?,?,'2025-01-01','complete',?,'边界样例')`).bind(id,'https://school.test/'+id,title,day,'边界样例正文').run();
  }
  await f.db.prepare(`INSERT INTO article_sources(article_id,source_id,first_seen_at,last_seen_at,discovery_class,date_precision,source_timezone)
    VALUES (?,'extra-0',0,0,'migrated','day','Asia/Shanghai')`).bind(memberArticle).run();
  const filename='attachment-1.pdf';
  await f.db.prepare("INSERT INTO attachments(id,article_id,name,original_url,filename,object_key,status,role) VALUES ('one',?,'补助表','https://school.test/p.pdf',?,'orig','complete','body-pdf')")
    .bind(a,filename).run();
  await f.db.prepare("UPDATE articles SET ocr_result_key='ocr' WHERE id=?").bind(a).run();
  await f.bucket.put('orig','%PDF-local');
  await f.bucket.put('ocr',JSON.stringify({htmlText:'详见附件',pages:[{page:1,filename,text:'缴费安排'},{page:2,filename,text:'每名学生补助 380 元'}]}));
  for(let i=0;i<6;i++)assert.equal((await f.fetch('/tick')).status,200);
  const query=async params=>{
    const query=params instanceof URLSearchParams?params:new URLSearchParams(params);
    const res=await f.fetch('/api/articles?'+query);return {status:res.status,...await res.json()};
  };
  const browse=await query({source:'jwc'});assert.equal(browse.total,2);assert.equal(queries.length,0);
  const results=await query({q:'补考'});
  assert.equal(results.status,200);assert.equal(results.searchKind,'related');
  assert.deepEqual(results.articles.map(r=>r.id),[a,b],'provider ranking wins over chronological order; repeated fragments collapse');
  assert.equal(results.articles[0].excerpt,'每名学生补助 380 元');
  assert.equal(results.articles[0].match.href,'/reader/'+a+'/'+filename+'?page=2');
  const filtered=await query({q:'没考过可以怎么申请',site,source:'jwc',from:'2026-02-01',to:'2026-02-01'});
  assert.deepEqual(filtered.articles.map(r=>r.id),[a],'D1 independently rejects out-of-range hits from the substitute');
  const config=queries.at(-1).kb_search_configs[0];
  assert.equal(config.id,'index');assert.equal(config.search_filters.length,3);
  const written=await buildSearchTags([{siteId:site,sourceId:'jwc'}],'2026-02-01');
  assert.ok(config.search_filters.every(group=>group.tags.some(tag=>written.includes(tag))));
  const multiParams=new URLSearchParams({q:'没考过可以怎么申请',site,from:'2026-02-01',to:'2026-02-02'});
  for(const sourceId of ['jwc','second','jwc'])multiParams.append('source',sourceId);
  const multi=await query(multiParams);
  assert.deepEqual(multi.articles.map(row=>row.id),[a,b],'source tags are ORed while site and date groups remain ANDed');
  const multiConfig=queries.at(-1).kb_search_configs[0];
  assert.equal(multiConfig.search_filters.length,3);
  const sourceTags=await Promise.all(['jwc','second'].map(async sourceId=>(await buildSearchTags([{sourceId}],null))[0]));
  assert.deepEqual(multiConfig.search_filters[1].tags,sourceTags);
  const selectedBoundarySources=['jwc','second',...Array.from({length:30},(_,i)=>'extra-'+i)];
  const boundaryParams=new URLSearchParams({q:'边界召回'});
  for(const sourceId of selectedBoundarySources)boundaryParams.append('source',sourceId);
  const beforeBoundary=queries.length;
  const boundary=await query(boundaryParams);
  assert.deepEqual(boundary.articles.map(row=>row.id),[memberArticle],'D1 checks secondary memberships and duplicate results collapse');
  const groups=queries.slice(beforeBoundary).map(request=>request.kb_search_configs[0].search_filters);
  assert.equal(groups.length,2);
  const expectedTags=await buildSearchTags(selectedBoundarySources.map(sourceId=>({sourceId})),null);
  assert.deepEqual(groups.flatMap(group=>group[0].tags).sort(),expectedTags);
  const boundaryListParams=new URLSearchParams();
  for(const sourceId of selectedBoundarySources)boundaryListParams.append('source',sourceId);
  const boundaryList=await query(boundaryListParams);
  assert.equal(boundaryList.total,3,'ordinary lists accept more than 31 sources without widening the selection');
  assert.deepEqual(boundaryList.articles.map(row=>row.id).sort(),[a,b,memberArticle].sort());
  assert.equal((await query({q:'无匹配'})).total,0);
  const key=await f.db.prepare('SELECT evidence_key FROM bailian_files WHERE article_id=? AND filename=?').bind(a,filename).first('evidence_key');
  const pageText='申请须知'.repeat(36)+'缴费期限'+'办理流程'.repeat(54);
  providerChunk='非原件标题：' + pageText;
  for(const repeated of [false,true]){
    await f.bucket.put(key,JSON.stringify([{number:1,text:repeated?pageText:'其他页面'},{number:2,text:pageText}]));
    const [hit]=(await query({q:'缴费期限'})).articles;
    assert.ok(hit.excerpt.startsWith('…'));
    assert.equal(hit.match.href,'/reader/'+a+'/'+filename+(repeated?'':'?page=2'));
  }
  const linked='e'.repeat(24);
  await notice(f.db,linked,'垦荒精神','','2026-01-01');
  await f.db.prepare("UPDATE articles SET status='linked' WHERE id=?").bind(linked).run();
  assert.equal((await query({q:'垦荒'})).articles[0].id,linked);
  assert.ok(!(await query({q:'垦荒',from:'2026-02-01'})).articles.some(row=>row.id===linked));
  fail=true;assert.equal((await query({q:'补考'})).status,503);
  assert.deepEqual((await query({q:'垦荒'})).articles.map(row=>row.id),[linked]);
  assert.equal((await query({from:'2026-02-02'})).total,1);
  // More linked titles than one page: the envelope reports one page and the provider is skipped.
  // The SQL bound itself is observed in article-read-queries.test.mjs.
  await f.db.batch(Array.from({length:25},(_,i)=>f.db.prepare(`INSERT INTO articles(id,source_id,url,title,published_at,discovered_at,status,body_text)
    VALUES (?,'jwc',?,?,'2025-12-01','2025-01-01','linked','')`).bind((0x100+i).toString(16).padStart(24,'0'),'https://school.test/l'+i,'垦荒计划第 '+i+' 期')));
  const before=queries.length;
  const paged=await query({q:'垦荒'});
  assert.equal(paged.articles.length,20);assert.equal(paged.total,20);assert.equal(paged.pageSize,20);
  assert.equal(new Set(paged.articles.map(row=>row.id)).size,20);
  assert.equal(queries.length,before,'a full page of linked titles skips the provider');
  // Local pagination and strict provider query validation share the HTTP entry.
  for(const [page,expected] of [['0',1],['-1',1],['2.9',2],['garbage',1],['501',500]]){
    const result=await query({page});
    assert.equal(result.page,expected);assert.equal(result.pageSize,20);
  }
  assert.equal((await query({q:'x'.repeat(101)})).status,400);
  const order=await f.fetch('/api/articles?'+new URLSearchParams({from:'2026-13-01',source:'missing'}));
  assert.equal(order.status,400);assert.equal((await order.json()).error,'发布日期范围无效');
  const unknown=await f.fetch('/api/articles?'+new URLSearchParams({source:'missing'}));
  assert.equal(unknown.status,400);assert.equal((await unknown.json()).error,'未知来源');
  await f.db.prepare("INSERT INTO sources(id,site_id,name,url) VALUES ('other','9527c4fa93c87021fea169ff','其他站点','https://other.test/')").run();
  const crossParams=new URLSearchParams({page:'2'});
  for(const sourceId of ['jwc','other','jwc'])crossParams.append('source',sourceId);
  const cross=await query(crossParams);
  assert.equal(cross.status,200);assert.equal(cross.total,28);assert.equal(cross.articles.length,8);
  assert.equal(new Set(cross.articles.map(row=>row.id)).size,8);
  const crossMismatch=await query('site='+site+'&source=jwc&source=other');
  assert.equal(crossMismatch.status,400);assert.equal(crossMismatch.error,'部门与栏目不匹配');
});
