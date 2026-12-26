import {archiveObjectKey} from './archive-objects.mjs';
import {readArchivedTables} from './reading-tables.mjs';
import {sha} from './utils.mjs';
import {readingExcerpt,readingTitleSql} from './reading.mjs';
import {fingerprintContent} from './archive-fingerprint.mjs';
import {pdfPages,PDF_TEXT_UNAVAILABLE} from './pdf-text.mjs';
import {adoptExistingOcrStatements,ocrTaskStatements,withOcrIdentity} from './archive-ocr.mjs';
import {applyOcrEntries,flattenOcrEntries,validateOcrProjection} from './archive-ocr-view.mjs';

export async function commitCaptureRevision(env,capture,context){
  const {taskId,attemptNo,fence}=context,timestamp=Date.now();
  const requirements=await Promise.all(capture.requirements.map(row=>withOcrIdentity(env,row)));
  if(!Number.isSafeInteger(capture.revisionNo)||capture.revisionNo<1
    ||new Set(requirements.map(row=>row.slotKey)).size!==requirements.length)throw new Error('Invalid capture inventory');
  const guard=`EXISTS(SELECT 1 FROM articles a JOIN tasks t ON t.article_id=a.id
    JOIN task_attempts attempt ON attempt.task_id=t.id AND attempt.attempt_no=t.attempt_no AND attempt.state='running'
    WHERE a.id=? AND a.capture_fence=? AND a.lease_until>? AND t.id=? AND t.attempt_no=? AND t.state='running')`;
  const args=[capture.articleId,fence,timestamp,taskId,attemptNo];
  const priorResult=await env.DB.prepare(`SELECT o.outcome,r.id,r.state FROM capture_observations o
    JOIN article_revisions r ON r.id=o.revision_id WHERE o.task_id=?`).bind(taskId).first();
  if(priorResult){
    const result=captureResult(capture,priorResult.id,priorResult.state,priorResult.outcome);
    const committed=await env.DB.batch([
      env.DB.prepare(`UPDATE task_attempts SET result_json=COALESCE(result_json,?)
        WHERE task_id=? AND attempt_no=? AND ${guard}`).bind(JSON.stringify(result),taskId,attemptNo,...args),
      env.DB.prepare(`UPDATE articles SET lease_until=0 WHERE id=? AND ${guard} RETURNING id`).bind(capture.articleId,...args),
    ]);
    if(!committed[1].results?.length)throw new Error('Capture fence expired before observation replay');
    return result;
  }
  const previous=await env.DB.prepare(`SELECT id,state,raw_fingerprint,semantic_fingerprint FROM article_revisions
    WHERE article_id=? AND revision_no<? ORDER BY revision_no DESC LIMIT 1`).bind(capture.articleId,capture.revisionNo).first();
  const previousReady=await env.DB.prepare(`SELECT r.semantic_fingerprint,r.fingerprint_version,r.title,
      ${readingTitleSql('r.title','a','r.observed_at')} AS reading_title
    FROM article_revisions r JOIN articles a ON a.id=r.article_id
    WHERE r.article_id=? AND r.revision_no<? AND r.state='ready' ORDER BY r.revision_no DESC LIMIT 1`).bind(capture.articleId,capture.revisionNo).first();
  // An incomplete observation keeps its original inventory. A fresh capture may
  // form a complete candidate, but may not fill unknown old bytes with new files.
  const unchanged=previous?.state==='ready'&&previous.raw_fingerprint===capture.rawFingerprint;
  const revisionId=unchanged?previous.id:(await sha(`revision:${taskId}`)).slice(0,24);
  const fileIdentity=requirements.filter(row=>row.kind==='attachment'||row.kind==='body_pdf');
  // Both historical MVP representations are valid: native text from every mixed
  // PDF page, or the pre-OCR unavailable marker. Never rewrite either baseline.
  const comparableFingerprints=previousReady?.fingerprint_version==='migration-body-files-v1'
    ?await migrationComparisonFingerprints(env,capture,fileIdentity)
    :new Set([capture.semanticFingerprint]);
  if(previousReady&&previousReady.title!==previousReady.reading_title&&capture.title===previousReady.reading_title){
    comparableFingerprints.add(await fingerprintContent({title:previousReady.title,body:await savedRawBody(env,capture),files:fileIdentity}));
  }
  const changeKind=!previousReady?'baseline':comparableFingerprints.has(previousReady.semantic_fingerprint)
    ?'presentation_only':'substantive';
  const blocked=requirements.some(row=>row.required&&row.state==='failed');
  const statements=capture.objects.map(object=>env.DB.prepare(`INSERT INTO artifact_objects(sha256,r2_key,byte_size,media_type,verified_at)
    SELECT ?,?,?,?,? WHERE ${guard} ON CONFLICT(sha256) DO NOTHING`)
    .bind(object.sha256,object.r2Key,object.byteSize,object.mediaType,object.verifiedAt,...args));
  if(!unchanged){
    statements.push(env.DB.prepare(`INSERT INTO article_revisions(id,article_id,revision_no,previous_revision_id,capture_task_id,
      observed_at,state,requirement_count,manifest_object_hash,raw_fingerprint,semantic_fingerprint,change_kind,title,published_at,source_metadata_json,diagnostics_json)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE ${guard} ON CONFLICT(capture_task_id) DO NOTHING`)
      .bind(revisionId,capture.articleId,capture.revisionNo,previous?.id??null,taskId,capture.observedAt,blocked?'blocked':'assembling',
        requirements.length,capture.manifestHash,capture.rawFingerprint,capture.semanticFingerprint,changeKind,capture.title,
        capture.publishedAt,JSON.stringify(capture.sourceMetadata),JSON.stringify(capture.diagnostics),...args));
    for(const row of requirements){
      statements.push(env.DB.prepare(`INSERT INTO revision_requirements(revision_id,slot_key,kind,original_url,filename,name,required,state,
        object_hash,input_hash,derived_output_id,fetched_at,error_code,processor,processor_version,options_hash)
        SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,? WHERE ${guard}
        AND EXISTS(SELECT 1 FROM article_revisions WHERE id=? AND capture_task_id=? AND state<>'ready')
        ON CONFLICT(revision_id,slot_key) DO NOTHING`)
        .bind(revisionId,row.slotKey,row.kind,row.originalUrl??null,row.filename??null,row.name??null,row.required?1:0,row.state,
          row.objectHash,row.inputHash,row.derivedOutputId,row.fetchedAt,row.errorCode,row.processor??null,row.processorVersion??null,
          row.optionsHash??null,...args,revisionId,taskId));
    }
    for(const row of requirements){
      statements.push(...await ocrTaskStatements(env,row,timestamp,{articleId:capture.articleId}));
      statements.push(...await adoptExistingOcrStatements(env,revisionId,row,timestamp));
    }
    const checkOutboxId=(await sha(`outbox:ready:${revisionId}:1`)).slice(0,24);
    statements.push(env.DB.prepare(`INSERT INTO outbox(id,topic,dedupe_key,payload_json,available_at,created_at,updated_at)
      SELECT ?,'feed-events',?,?,?,?,?
      WHERE ${guard} AND EXISTS(SELECT 1 FROM article_revisions WHERE id=? AND article_id=? AND state<>'ready')
      ON CONFLICT(topic,dedupe_key) DO NOTHING`)
      .bind(checkOutboxId,`ready:${revisionId}:1`,JSON.stringify({v:1,type:'check-ready',outboxId:checkOutboxId,revisionId,generation:1}),
        timestamp,timestamp,timestamp,...args,revisionId,capture.articleId));
  }
  statements.push(env.DB.prepare(`INSERT INTO capture_observations(task_id,article_id,revision_id,observed_at,outcome)
    SELECT ?,?,?,?,? WHERE ${guard} AND EXISTS(SELECT 1 FROM article_revisions WHERE id=? AND article_id=?)
    ON CONFLICT(task_id) DO NOTHING`)
    .bind(taskId,capture.articleId,revisionId,capture.observedAt,unchanged?'unchanged':'new',...args,revisionId,capture.articleId));
  const resultState=unchanged?'ready':blocked?'blocked':'assembling';
  const result=captureResult(capture,revisionId,resultState,unchanged?'unchanged':'new');
  const receiptIndex=statements.length;
  statements.push(env.DB.prepare(`UPDATE task_attempts SET result_json=COALESCE(result_json,
      (SELECT json_set(?,'$.revisionState',state,'$.status',CASE WHEN state='ready' THEN 'complete' ELSE 'partial' END)
       FROM article_revisions WHERE id=?)) WHERE task_id=? AND attempt_no=?
    AND ${guard} AND EXISTS(SELECT 1 FROM capture_observations WHERE task_id=? AND revision_id=?) RETURNING result_json`)
    .bind(JSON.stringify(result),revisionId,taskId,attemptNo,...args,taskId,revisionId));
  statements.push(env.DB.prepare(`UPDATE articles SET
      latest_observed_revision_id=CASE WHEN NOT EXISTS(SELECT 1 FROM article_revisions current
        WHERE current.id=articles.latest_observed_revision_id AND current.revision_no>=?) THEN ? ELSE latest_observed_revision_id END,
      latest_ready_revision_id=COALESCE((SELECT revision_id FROM article_read_models WHERE article_id=articles.id),latest_ready_revision_id),lease_until=0
    WHERE id=? AND ${guard} AND EXISTS(SELECT 1 FROM capture_observations WHERE task_id=? AND revision_id=?) RETURNING id`)
    .bind(unchanged?(await env.DB.prepare('SELECT revision_no FROM article_revisions WHERE id=?').bind(revisionId).first()).revision_no:capture.revisionNo,
      revisionId,capture.articleId,...args,taskId,revisionId));
  const committed=await env.DB.batch(statements);
  if(!committed.at(-1).results?.length)throw new Error('Capture fence expired before revision commit');
  const receipt=committed[receiptIndex].results?.[0]?.result_json;
  if(!receipt)throw new Error('Capture task result was not saved');
  return JSON.parse(receipt);
}
function captureResult(capture,revisionId,state,outcome){
  return {id:capture.articleId,revisionId,revisionState:state,status:state==='ready'?'complete':'partial',outcome,
    attachments:capture.requirements.filter(row=>row.kind==='attachment'||row.kind==='body_pdf').length,
    creditsUsed:capture.creditsUsed};
}

async function migrationComparisonFingerprints(env,capture,files){
  const fingerprints=new Set([await fingerprintContent({title:capture.title,body:capture.body,files})]);
  if(capture.migrationSemanticFingerprint)fingerprints.add(capture.migrationSemanticFingerprint);
  const body=await savedRawBody(env,capture);
  let migrationBody=body;
  for(const requirement of files.filter(row=>row.kind==='body_pdf')){
    const object=capture.objects.find(item=>item.sha256===requirement.objectHash);
    if(!object)throw new Error('Saved body PDF evidence is missing from the capture');
    const stored=await env.ARCHIVE.get(object.r2Key);
    if(!stored)throw new Error('Saved body PDF is unavailable');
    const analysis=await pdfPages(await stored.arrayBuffer());
    const nativeText=analysis.pages.filter(page=>!page.needsOcr).map(page=>page.text.trim())
      .filter(Boolean).join('\n\n');
    migrationBody+='\n\n'+(nativeText||PDF_TEXT_UNAVAILABLE);
  }
  fingerprints.add(await fingerprintContent({title:capture.title,body:migrationBody,files}));
  return fingerprints;
}

async function savedRawBody(env,capture){
  const object=capture.objects.find(item=>item.sha256===capture.sourceBodyHash);
  if(!object)throw new Error('Saved raw body evidence is missing from the capture');
  const stored=await env.ARCHIVE.get(object.r2Key);
  if(!stored)throw new Error('Saved raw body is unavailable');
  return stored.text();
}

// Readability is independent of eligibility for notifications. Only ordinary
// attachment gaps can relax the ready gate; never substitute another revision's files.
const readableRevisionSql=`(r.state='ready' OR (
  EXISTS(SELECT 1 FROM revision_requirements q WHERE q.revision_id=r.id AND q.kind='body' AND q.state='fulfilled' AND q.object_hash IS NOT NULL)
  AND EXISTS(SELECT 1 FROM revision_requirements q WHERE q.revision_id=r.id AND q.required=1 AND q.kind='attachment' AND q.state<>'fulfilled')
  AND NOT EXISTS(SELECT 1 FROM revision_requirements q WHERE q.revision_id=r.id AND q.required=1 AND q.kind<>'attachment' AND q.state<>'fulfilled')
))`;

const revisionColumns=`r.id,r.article_id AS articleId,r.revision_no AS revisionNo,${readingTitleSql('r.title','a','r.observed_at')} AS title,r.state,r.observed_at AS observedAt,
  ${readableRevisionSql} AS readable,r.ready_at AS readyAt,r.change_kind AS changeKind,
  (SELECT COUNT(*) FROM revision_requirements q WHERE q.revision_id=r.id AND q.required=1 AND q.state<>'fulfilled') AS missingCount`;
const iso=value=>value===null?null:new Date(value).toISOString();
const presentRevision=row=>({...row,readable:!!row.readable,observedAt:iso(row.observedAt),readyAt:iso(row.readyAt)});

function historyStatement(env,articleId){
  return env.DB.prepare(`SELECT ${revisionColumns} FROM article_revisions r JOIN articles a ON a.id=r.article_id WHERE r.article_id=? ORDER BY r.revision_no DESC`).bind(articleId);
}

export async function listRevisions(env,articleId){
  const rows=await historyStatement(env,articleId).all();
  return rows.results.map(presentRevision);
}
export async function readRevision(env,articleId,revisionId,{current=false,history=false}={}){
  const statements=[
    env.DB.prepare(`SELECT ${revisionColumns},r.published_at AS publishedAt,
        a.source_id AS sourceId,s.name AS sourceName,a.url,r.source_metadata_json AS sourceMetadata
      FROM article_revisions r JOIN articles a ON a.id=r.article_id JOIN sources s ON s.id=a.source_id
      WHERE r.id=? AND r.article_id=?`).bind(revisionId,articleId),
    env.DB.prepare(`SELECT q.slot_key AS slotKey,q.kind,q.required,q.state,q.filename,q.name,q.original_url AS originalUrl,
        q.fetched_at AS fetchedAt,q.error_code AS error,q.object_hash AS objectHash,o.r2_key AS objectKey,o.byte_size AS bytes,o.media_type AS contentType,
        q.input_hash AS inputHash,q.derived_output_id AS derivedOutputId
      FROM revision_requirements q LEFT JOIN artifact_objects o ON o.sha256=q.object_hash WHERE q.revision_id=? ORDER BY q.slot_key`)
      .bind(revisionId),
  ];
  if(current)statements.push(env.DB.prepare(`SELECT readable_text,ocr_result_hash AS ocrResultHash,ocr_model AS ocrModel,
    ocr_updated_at AS ocrUpdatedAt FROM article_read_models WHERE article_id=? AND revision_id=?`).bind(articleId,revisionId));
  if(history)statements.push(historyStatement(env,articleId));
  let result;
  try{
    result=await env.DB.batch(statements);
  }catch(error){
    // History is optional. If its query failed, keep the current read usable
    // and let the reader retry the independent history endpoint.
    if(!history)throw error;
    return readRevision(env,articleId,revisionId,{current});
  }
  const row=result[0].results[0],rows=result[1];
  if(!row)return null;
  const model=current?result[2].results[0]:null;
  const readable=!!row.readable,base=`/api/articles/${articleId}/revisions/${revisionId}`;
  // Validate the archived body even when a projected text is available. Never
  // serve a projection for a missing original, or reuse OCR across requests.
  const [body,entries]=await Promise.all([
    readable?revisionBody(env,rows.results,model):'',
    readable?frozenOcrEntries(env,rows.results):undefined,
  ]);
  const bodyText=!model&&entries?.length?applyOcrEntries(body,entries):body;
  const ocr=await revisionOcr(env,rows.results,model,entries);
  const {tableMarkupHash}=JSON.parse(row.sourceMetadata);
  // Older captures and migrated versions predate the compact markup hint.
  const tableKey=tableMarkupHash===undefined?rows.results.find(item=>item.kind==='snapshot')?.objectKey
    :tableMarkupHash?archiveObjectKey(tableMarkupHash):null;
  const readingTables=readable?await readArchivedTables(env,tableKey,ocr?.htmlText||bodyText):[];
  const files=rows.results.filter(item=>item.kind==='attachment'||item.kind==='body_pdf');
  const attachments=files.map(item=>({id:`${revisionId}:${item.slotKey}`,name:item.name,filename:item.filename,
    bytes:item.bytes??null,contentType:item.contentType??null,status:item.state==='fulfilled'?'complete':item.state,
    error:item.error,role:item.kind==='body_pdf'?'body-pdf':'attachment',originalUrl:item.originalUrl,
    url:readable&&item.state==='fulfilled'&&item.objectKey?`${base}/files/${item.filename}`:null,downloadUrl:readable&&item.state==='fulfilled'&&item.objectKey?`${base}/files/${item.filename}?download=1`:null}));
  const revision=presentRevision(Object.fromEntries(Object.keys({id:1,articleId:1,revisionNo:1,title:1,state:1,readable:1,observedAt:1,readyAt:1,changeKind:1,missingCount:1}).map(key=>[key,row[key]])));
  return {revision,...(history?{revisions:result.at(-1).results.map(presentRevision)}:{}),requirements:rows.results.map(({objectHash,objectKey,...item})=>({...item,fetchedAt:iso(item.fetchedAt)})),
    article:{id:articleId,title:row.title,sourceId:row.sourceId,sourceName:row.sourceName,url:row.url,publishedAt:row.publishedAt,
      capturedAt:revision.observedAt,status:row.state==='ready'?'complete':'partial',attachmentCount:attachments.length,excerpt:readingExcerpt(bodyText),bodyText,bodyHtml:null,...(readingTables.length?{readingTables}:{}),...(ocr?{ocr}:{}),
      error:readable?null:`${row.missingCount} 项必要内容尚未完成`,
      snapshotUrl:rows.results.some(item=>item.kind==='snapshot'&&item.state==='fulfilled'&&item.objectKey&&item.bytes>0)?`${base}/snapshot`:null,screenshotUrl:readable&&rows.results.some(item=>item.kind==='screenshot'&&item.state==='fulfilled'&&item.objectKey)?`${base}/screenshot`:null},attachments};
}

async function revisionBody(env,requirements,model){
  const body=requirements.find(item=>item.kind==='body');
  if(!body?.objectKey)throw new Error('Ready revision body is missing');
  if(model){
    if(!await env.ARCHIVE.head(body.objectKey))throw new Error('Ready revision body is missing');
    return model.readable_text;
  }
  return (await env.ARCHIVE.get(body.objectKey)).text();
}

async function frozenOcrEntries(env,requirements){
  const entries=[];
  for(const requirement of requirements.filter(item=>item.kind==='body_ocr')){
    if(requirement.state!=='fulfilled'||!requirement.objectHash)continue;
    const object=await env.ARCHIVE.get(archiveObjectKey(requirement.objectHash));
    if(!object)throw new Error('Frozen OCR result is unavailable');
    const output=await object.json();
    if(output?.inputHash!==requirement.inputHash||!Array.isArray(output.pages))throw new Error('Frozen OCR identity is invalid');
    entries.push({slotKey:requirement.slotKey,inputHash:requirement.inputHash,resultHash:requirement.objectHash,
      filename:requirement.filename,model:output.model??null,updatedAt:output.createdAt??null,pages:output.pages});
  }
  return entries;
}

export async function revisionOcr(env,requirements,projection=null,frozen){
  const rows=requirements.filter(item=>item.kind==='body_ocr');
  if(!rows.length)return null;
  if(rows.some(item=>item.state!=='fulfilled'||!item.objectHash))return {status:'pending',model:env.PDF_OCR_MODEL??'textin-xparse-auto',htmlText:'',pages:[],updatedAt:null};
  if(projection?.ocrResultHash){
    const object=await env.ARCHIVE.get(archiveObjectKey(projection.ocrResultHash));
    if(!object)throw new Error('Current projection OCR result is unavailable');
    const output=await object.json();
    if(Array.isArray(output?.inputs)){
      validateOcrProjection(output,rows);
      return {status:'complete',model:projection.ocrModel??output.model??env.PDF_OCR_MODEL??'textin-xparse-auto',htmlText:'',
        pages:flattenOcrEntries(output.inputs),updatedAt:projection.ocrUpdatedAt??output.updatedAt??null};
    }
    if(!rows.some(item=>item.inputHash===output?.inputHash)||!Array.isArray(output.pages))throw new Error('Current projection OCR identity is invalid');
    const filenameByInput=new Map(rows.map(item=>[item.inputHash,item.filename]));
    return {status:'complete',model:projection.ocrModel??output.model??env.PDF_OCR_MODEL??'textin-xparse-auto',htmlText:'',
      pages:output.pages.map(page=>({page:page.index+1,filename:filenameByInput.get(output.inputHash)??null,
        source:page.source==='native'?'native':'ocr',markdown:String(page.markdown??page.text??''),text:String(page.text??'')})),
      updatedAt:projection.ocrUpdatedAt??output.createdAt??null};
  }
  const entries=frozen??await frozenOcrEntries(env,rows);
  let model=env.PDF_OCR_MODEL??'textin-xparse-auto',updatedAt=null;
  for(const entry of entries){
    model=entry.model??model;
    updatedAt=entry.updatedAt??updatedAt;
  }
  return {status:'complete',model,htmlText:'',pages:flattenOcrEntries(entries),updatedAt};
}

export async function revisionArtifact(env,articleId,revisionId,{filename,kind}){
  return env.DB.prepare(`SELECT q.filename,q.name,q.kind,o.r2_key AS objectKey,o.media_type AS contentType,${readableRevisionSql} AS readable,o.byte_size AS bytes
    FROM article_revisions r JOIN revision_requirements q ON q.revision_id=r.id JOIN artifact_objects o ON o.sha256=q.object_hash
    WHERE r.article_id=? AND r.id=? AND q.state='fulfilled' AND ${filename?"q.filename=? AND q.kind IN ('attachment','body_pdf')":'q.kind=?'}`)
    .bind(articleId,revisionId,filename||kind).first();
}
