import {readArchivedTables} from './reading-tables.mjs';
import {json} from './utils.mjs';
import {createSources,readerSources} from './sources.mjs';
import {serveObject,serveSnapshot} from './storage.mjs';
import {archiveRoute} from './archive-api.mjs';
import {articlePageSize,versionedList} from './article-read-queries.mjs';
import {noticeFilters,noticeWhere} from './bailian-filters.mjs';
import {bailianSearch} from './bailian-search.mjs';
const columns=`a.id,a.title,a.source_id AS sourceId,s.name AS sourceName,a.url,NULLIF(a.published_at,'unknown') AS publishedAt,a.captured_at AS capturedAt,a.status,a.attachment_count AS attachmentCount,a.excerpt`;
// Only used after the normal live access check, and only for the default page.
export async function readHome(env){
  const [list,sources]=await Promise.all([
    versionedList(env,noticeFilters(new URLSearchParams(),[]),'',1),
    readerSources(env),
  ]);
  return {...list,sources};
}

export async function apiRoute(request,env,{admin=false}={}){
  const url=new URL(request.url),path=url.pathname,dynamic=env.SOURCE_MANAGEMENT_ENABLED==='true';
  if(!['GET','HEAD'].includes(request.method))return json({error:'Method not allowed'},405);
  if(path==='/api/articles'||path==='/api/articles/search'){
    const configuredSources=url.searchParams.has('site')||url.searchParams.has('source')?await readerSources(env):[];
    const filters=noticeFilters(url.searchParams,configuredSources);
    if(filters.error)return json({error:filters.error},400);
    const query=(url.searchParams.get('q')||'').trim();
    if(path==='/api/articles/search'||(query&&env.BAILIAN_SEARCH_READS==='true')){
      if(!query||[...query].length>100)return json({error:'请输入不超过 100 个字符的搜索词'},400);
      const preview=admin&&path==='/api/articles/search'&&url.searchParams.get('preview')==='1'&&env.BAILIAN_SEARCH_WRITES==='true';
      if(env.BAILIAN_SEARCH_READS!=='true'&&!preview)return json({error:'通知搜索暂未启用'},503);
      return bailianSearch(env,query,filters,configuredSources);
    }
    const q=query.slice(0,100);
    const page=Math.min(500,Math.max(1,parseInt(url.searchParams.get('page')??'1')||1));
    if(env.ARCHIVE_READS_ENABLED==='true')return json(await versionedList(env,filters,q,page));
    const {clauses:where,bindings:bind}=noticeWhere(filters,"NULLIF(a.published_at,'unknown')",dynamic);
    let join='';
    if(q){
      if([...q].length>=3){join=' JOIN article_search f ON f.id=a.id';where.push('article_search MATCH ?');bind.push('"'+q.replace(/"/g,'""')+'"');}
      else{const like='%'+q.replace(/[\\%_]/g,'\\$&')+'%';where.push("(a.title LIKE ? ESCAPE '\\' OR a.body_text LIKE ? ESCAPE '\\')");bind.push(like,like);}
    }
    const filter=where.length?' WHERE '+where.join(' AND '):'';
    const count=await env.DB.prepare(`SELECT COUNT(*) AS n FROM articles a${join}${filter}`).bind(...bind).first();
    const rows=await env.DB.prepare(`SELECT ${columns} FROM articles a JOIN sources s ON s.id=a.source_id${join}${filter} ORDER BY a.published_at DESC,a.id LIMIT ? OFFSET ?`).bind(...bind,articlePageSize,(page-1)*articlePageSize).all();
    return json({articles:rows.results,total:count.n,page,pageSize:articlePageSize});
  }
  const archived=await archiveRoute(request,env);if(archived)return archived;
  if(path==='/api/sources'){
    if(dynamic&&request.headers.get('X-Feed-View')==='catalog')return json({sources:await readerSources(env)});
    if(dynamic){const sources=await createSources(env).listSources();return json({sources:sources.map(source=>({id:source.id,siteId:source.siteId,siteName:source.siteName,name:source.name,url:source.url,listUrl:source.listUrl??null,enabled:source.enabled,siteEnabled:source.siteEnabled,validationState:source.validationState,refreshIntervalSec:source.refreshIntervalSec,nextDiscoveryAt:source.nextDiscoveryAt,scheduledDiscoveryAt:source.scheduledDiscoveryAt,articleCount:source.articleCount,lastRunAt:source.lastRunAt??null,error:source.error??null}))});}
    const configuredSources=await createSources(env).all();
    const rows=await env.DB.prepare('SELECT s.*, (SELECT COUNT(*) FROM articles a WHERE a.source_id=s.id) AS articleCount FROM sources s').all();
    return json({sources:configuredSources.map(s=>{const row=rows.results.find(r=>r.id===s.id);return {id:s.id,siteId:s.siteId,siteName:s.name,name:s.name,url:s.url,listUrl:s.listUrls[0]??s.url,articleCount:row?.articleCount??0,lastRunAt:row?.last_run_at??null,error:row?.error??null};})});
  }
  const detail=/^\/api\/articles\/([a-f0-9]{24})$/.exec(path);
  if(detail){
    const article=await env.DB.prepare(`SELECT ${columns},a.body_text AS bodyText,a.error,a.snapshot_key,a.screenshot_key,a.ocr_result_key FROM articles a JOIN sources s ON s.id=a.source_id WHERE a.id=?`).bind(detail[1]).first();
    if(!article)return json({error:'通知不存在'},404);
    const rows=await env.DB.prepare('SELECT id,name,bytes,content_type AS contentType,status,error,filename,role,original_url AS originalUrl FROM attachments WHERE article_id=? ORDER BY id').bind(article.id).all();
    article.bodyHtml=null;article.snapshotUrl=article.snapshot_key?`/api/snapshots/${article.id}`:null;article.screenshotUrl=article.screenshot_key?`/api/screenshots/${article.id}`:null;
    if(article.ocr_result_key){
      const reading=await env.ARCHIVE.get(article.ocr_result_key);
      if(reading)article.ocr=await reading.json();
    }
    const tables=await readArchivedTables(env,article.snapshot_key,article.ocr?.htmlText||article.bodyText);
    if(tables.length)article.readingTables=tables;
    delete article.ocr_result_key;
    delete article.snapshot_key;delete article.screenshot_key;
    return json({article,attachments:rows.results.map(row=>{const file=row.filename?`/api/files/${article.id}/${row.filename}`:null;return {...row,url:file,downloadUrl:file?file+'?download=1':null};})});
  }
  const file=/^\/api\/files\/([a-f0-9]{24})\/(attachment-\d+\.(?:pdf|docx?|xlsx?|pptx?|zip|rar|7z|bin))$/.exec(path);
  if(file){
    const row=await env.DB.prepare('SELECT * FROM attachments WHERE article_id=? AND filename=? AND object_key IS NOT NULL').bind(file[1],file[2]).first();
    if(!row)return json({error:'附件尚未存档'},404);
    const pdf=file[2].endsWith('.pdf');
    return serveObject(request,env,row.object_key,{name:row.name,type:pdf?'application/pdf':'application/octet-stream',download:!pdf||url.searchParams.has('download')});
  }
  const snapshot=/^\/api\/(snapshots|screenshots)\/([a-f0-9]{24})$/.exec(path);
  if(snapshot){
    const article=await env.DB.prepare('SELECT id,snapshot_key,screenshot_key FROM articles WHERE id=?').bind(snapshot[2]).first();if(!article)return json({error:'通知不存在'},404);
    return snapshot[1]==='snapshots'?serveSnapshot(env,article):article.screenshot_key?serveObject(request,env,article.screenshot_key,{type:'image/png'}):json({error:'截图尚未存档'},404);
  }
  return json({error:'Not found'},404);
}
