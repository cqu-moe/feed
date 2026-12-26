import {json} from './utils.mjs';
import {listRevisions,readRevision,revisionArtifact} from './archive-versions.mjs';
import {serveObject,serveSnapshot} from './storage.mjs';

export async function archiveRoute(request,env){
  if(env.ARCHIVE_READS_ENABLED!=='true')return null;
  const url=new URL(request.url),path=url.pathname;
  const includeHistory=request.headers.get('X-Feed-View')==='detail';
  const history=/^\/api\/articles\/([a-f0-9]{24})\/revisions$/.exec(path);
  if(history)return json({revisions:await listRevisions(env,history[1])});
  const version=/^\/api\/articles\/([a-f0-9]{24})\/revisions\/([a-f0-9]{24})(?:\/(snapshot|screenshot|files\/(attachment-\d+\.(?:pdf|docx?|xlsx?|pptx?|zip|rar|7z|bin))))?$/.exec(path);
  if(version){
    const [,articleId,revisionId,artifact,filename]=version;
    if(!artifact){const detail=await readRevision(env,articleId,revisionId,{history:includeHistory});return detail?json(detail):json({error:'版本不存在'},404);}
    const object=await revisionArtifact(env,articleId,revisionId,{filename,kind:artifact});
    if(!object)return json({error:'版本产物尚未保存'},404);
    // A verified snapshot is usable while an unrelated attachment or OCR is pending.
    const snapshotPart=object.bytes>0&&(artifact==='snapshot'||(object.kind==='body_pdf'&&filename?.endsWith('.pdf')));
    if(!object.readable&&!snapshotPart)return json({error:'版本仍有缺项，尚未开放阅读'},409);
    if(artifact==='snapshot'){
      const files=await env.DB.prepare(`SELECT filename,original_url AS originalUrl FROM revision_requirements WHERE revision_id=?
        AND (kind='body_pdf' OR (kind='attachment' AND ?=1)) AND state='fulfilled'`).bind(revisionId,object.readable).all();
      return serveSnapshot(env,{id:articleId,snapshot_key:object.objectKey},{files:files.results.map(row=>row.filename),fileReferences:files.results,revisionId});
    }
    const pdf=filename?.endsWith('.pdf');
    return serveObject(request,env,object.objectKey,{name:filename?object.name:undefined,
      type:filename?(pdf?'application/pdf':'application/octet-stream'):'image/png',
      download:Boolean(filename&&(!pdf||url.searchParams.has('download')))});
  }
  const current=/^\/api\/articles\/([a-f0-9]{24})$/.exec(path);
  if(current){
    const article=await env.DB.prepare('SELECT latest_ready_revision_id,latest_observed_revision_id,prefix FROM articles WHERE id=?').bind(current[1]).first();
    if(!article)return json({error:'通知不存在'},404);
    if(article.latest_ready_revision_id)return json(await readRevision(env,current[1],article.latest_ready_revision_id,{current:true,history:includeHistory}));
    if(article.latest_observed_revision_id)return json(await readRevision(env,current[1],article.latest_observed_revision_id,{history:includeHistory}));
    return null;
  }
  return null;
}
