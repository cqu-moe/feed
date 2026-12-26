async function memberTag(kind,id){
  const bytes=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(id)));
  return kind+'-'+Array.from(bytes.subarray(0,10),b=>b.toString(16).padStart(2,'0')).join('');
}
const validDay=value=>/^\d{4}-\d{2}-\d{2}$/.test(value)&&value.slice(0,4)!=='0000'&&
  Number.isFinite(Date.parse(value))&&new Date(value).toISOString().slice(0,10)===value;
// Leaves are UTC calendar days from 0001 to 9999. A point has at most 23
// ancestors; every closed interval has at most 44 disjoint tree tags. This
// keeps even open-ended queries inside Bailian's tag-count and length limits.
const firstDay=Date.parse('0001-01-01'), leafBase=2**22;
const leaf=day=>leafBase+(Date.parse(day)-firstDay)/86400000;
const dayTag=node=>'d-'+node.toString(36);

export async function buildSearchTags(memberships,publishedDay){
  const tags=new Set();
  for(const {siteId,sourceId} of memberships){
    if(siteId)tags.add(await memberTag('s',siteId));
    if(sourceId)tags.add(await memberTag('c',sourceId));
  }
  if(publishedDay&&validDay(publishedDay)){
    for(let node=leaf(publishedDay);node;node=Math.floor(node/2))tags.add(dayTag(node));
  }
  return [...tags].sort();
}

function dateTags(from,to){
  let left=leaf(from||'0001-01-01'),right=leaf(to||'9999-12-31');
  const tags=[];
  while(left<=right){
    if(left%2===1)tags.push(dayTag(left++));
    if(right%2===0)tags.push(dayTag(right--));
    left=Math.floor(left/2);
    right=Math.floor(right/2);
  }
  return tags;
}

// Membership tags are 22 characters each. Bailian allows 700 characters per OR group.
// D1 always enforces the exact selection, including secondary memberships.
const maxMemberTags=Math.floor(700/22);

async function exactSourceTags(ids,sources){
  if(ids.length<=maxMemberTags)return Promise.all(ids.map(id=>memberTag('c',id)));

  // Only complete sites are interchangeable with their columns. An unselected
  // column could otherwise occupy the whole ranked window before D1 sees it.
  const selected=new Set(ids),groups=new Map();
  for(const {siteId,id} of sources){
    const group=groups.get(siteId)??[];
    group.push(id);
    groups.set(siteId,group);
  }
  const tags=[];
  for(const [siteId,columns] of groups){
    if(siteId&&columns.length>1&&columns.every(id=>selected.has(id))){
      tags.push(memberTag('s',siteId));
      for(const id of columns)selected.delete(id);
    }
  }
  for(const id of selected)tags.push(memberTag('c',id));
  return Promise.all(tags);
}

export function noticeFilters(params,sources){
  const site=params.get('site')||'';
  const sourceIds=[...new Set(params.getAll('source').filter(Boolean))];
  const from=params.get('from')||'',to=params.get('to')||'';
  if((from&&!validDay(from))||(to&&!validDay(to))||(from&&to&&from>to))return {error:'发布日期范围无效'};
  const byId=new Map(sources.map(s=>[s.id,s]));
  const selected=sourceIds.map(id=>byId.get(id));
  if(selected.some(s=>!s))return {error:'未知来源'};
  if(site&&(!sources.some(s=>s.siteId===site)||selected.some(s=>s.siteId!==site)))return {error:'部门与栏目不匹配'};
  const ids=sourceIds.length?sourceIds:site?sources.filter(s=>s.siteId===site).map(s=>s.id):[];
  return {site,source:sourceIds[0]||'',from,to,sourceIds:ids};
}

// Build remote tags only for keyword search. Each request ANDs its own
// column union with the same site and date constraints.
export async function searchTagBatches({site,source,sourceIds,from,to},sources){
  const siteTag=site?await memberTag('s',site):null;
  const sites=siteTag?[[siteTag]]:[];
  const dates=from||to?[dateTags(from,to)]:[];
  const tags=source?await exactSourceTags(sourceIds,sources):[];
  if(!tags.length||(tags.length===1&&tags[0]===siteTag))return [[...sites,...dates]];
  const batches=[];
  for(let i=0;i<tags.length;i+=maxMemberTags){
    batches.push([...sites,tags.slice(i,i+maxMemberTags),...dates]);
  }
  return batches;
}

export function noticeWhere(filters,daySql,dynamic){
  const clauses=[],bindings=[];
  if(filters.sourceIds.length){
    const ids='SELECT value FROM json_each(?)';
    const primary='a.source_id IN ('+ids+')';
    clauses.push(dynamic?'('+primary+' OR EXISTS(SELECT 1 FROM article_sources member WHERE member.article_id=a.id AND member.source_id IN ('+ids+')))':primary);
    bindings.push(JSON.stringify(filters.sourceIds));
    if(dynamic)bindings.push(JSON.stringify(filters.sourceIds));
  }
  if(filters.from){clauses.push('substr('+daySql+',1,10)>=?');bindings.push(filters.from);}
  if(filters.to){clauses.push('substr('+daySql+',1,10)<=?');bindings.push(filters.to);}
  return {clauses,bindings};
}
