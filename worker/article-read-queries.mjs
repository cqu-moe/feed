import {noticeWhere} from './bailian-filters.mjs';
import {readingTitleSql} from './reading.mjs';

const publishedDay="NULLIF(COALESCE(r.published_at,observed.published_at,a.published_at),'unknown')";
const storedTitle='COALESCE(m.title,observed.title,a.title)';
const title=readingTitleSql(storedTitle,'a.title','COALESCE(r.observed_at,observed.observed_at)');
export const articlePageSize=20;

function readingTitleClauses(query){
  const clauses=[],bindings=[];
  if(!query)return {clauses,bindings};
  if([...query].length>=3){
    clauses.push(`(EXISTS(SELECT 1 FROM article_read_search WHERE id=a.id AND article_read_search MATCH ?)
      OR (${title}<>${storedTitle} AND ${title} LIKE ? ESCAPE '\\')
      OR (m.article_id IS NULL AND observed.id IS NULL
        AND EXISTS(SELECT 1 FROM article_search WHERE id=a.id AND article_search MATCH ?)))`);
    const match='"'+query.replace(/"/g,'""')+'"';bindings.push(match,'%'+query.replace(/[\\%_]/g,'\\$&')+'%',match);
  }else{
    clauses.push(`(${title} LIKE ? ESCAPE '\\'
      OR (CASE WHEN m.article_id IS NOT NULL THEN m.readable_text
        WHEN observed.id IS NULL THEN a.body_text ELSE '' END LIKE ? ESCAPE '\\'))`);
    const match='%'+query.replace(/[\\%_]/g,'\\$&')+'%';bindings.push(match,match);
  }
  return {clauses,bindings};
}

async function articleCards(env,clauses,bindings,page,includeCount){
  const from=`FROM articles a JOIN sources s ON s.id=a.source_id LEFT JOIN article_read_models m ON m.article_id=a.id
    LEFT JOIN article_revisions r ON r.id=m.revision_id
    LEFT JOIN article_revisions observed ON observed.id=a.latest_observed_revision_id`;
  const where=clauses.length?' WHERE '+clauses.join(' AND '):'';
  const count=includeCount?await env.DB.prepare(`SELECT COUNT(*) AS n ${from}${where}`).bind(...bindings).first():null;
  const rows=await env.DB.prepare(`SELECT a.id,${title} AS title,a.source_id AS sourceId,s.name AS sourceName,a.url,
    ${publishedDay} AS publishedAt,a.captured_at AS capturedAt,
    COALESCE(r.observed_at,observed.observed_at) AS revisionObservedAt,
    CASE WHEN m.revision_id IS NOT NULL THEN 'complete' WHEN observed.id IS NOT NULL THEN 'partial' ELSE a.status END AS status,
    CASE WHEN m.revision_id IS NULL AND observed.id IS NULL THEN a.attachment_count ELSE (SELECT COUNT(*) FROM revision_requirements q
      WHERE q.revision_id=COALESCE(m.revision_id,observed.id) AND q.kind IN ('attachment','body_pdf')) END AS attachmentCount,
    COALESCE(m.summary,a.excerpt) AS excerpt ${from}${where} ORDER BY publishedAt DESC,a.id LIMIT ? OFFSET ?`)
    .bind(...bindings,includeCount?articlePageSize:100,(page-1)*articlePageSize).all();
  return {articles:rows.results.map(({revisionObservedAt,...row})=>({...row,capturedAt:revisionObservedAt===null?row.capturedAt:new Date(revisionObservedAt).toISOString()})),total:count?.n??rows.results.length,page,pageSize:articlePageSize};
}

export async function linkedTitleCards(env,filters,query){
  const {clauses,bindings}=noticeWhere(filters,publishedDay,env.SOURCE_MANAGEMENT_ENABLED==='true');
  clauses.push("a.status='linked' AND instr(lower(a.title),lower(?))>0");
  bindings.push(query);
  return (await articleCards(env,clauses,bindings,1,false)).articles;
}

// The archive list and related search must present the same title/date/reading identity.
export async function relatedArticleCards(env,filters,ids){
  if(!ids.length)return [];
  const {clauses,bindings}=noticeWhere(filters,publishedDay,env.SOURCE_MANAGEMENT_ENABLED==='true');
  clauses.push('a.id IN (SELECT value FROM json_each(?))');
  bindings.push(JSON.stringify(ids));
  clauses.push("(m.revision_id IS NOT NULL OR (observed.id IS NULL AND a.status='complete'))");
  return (await articleCards(env,clauses,bindings,1,false)).articles;
}

export async function versionedList(env,filters,query,page){
  const {clauses,bindings}=noticeWhere(filters,publishedDay,env.SOURCE_MANAGEMENT_ENABLED==='true');
  const search=readingTitleClauses(query);
  clauses.push(...search.clauses);bindings.push(...search.bindings);
  return articleCards(env,clauses,bindings,page,true);
}
