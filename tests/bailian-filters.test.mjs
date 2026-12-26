import assert from 'node:assert/strict';
import test from 'node:test';
import {noticeFilters,noticeWhere,buildSearchTags,searchTagBatches} from '../worker/bailian-filters.mjs';

async function singleBatch(filters,sources){
  const batches=await searchTagBatches(filters,sources);
  assert.equal(batches.length,1);
  return batches[0];
}

test('range pushdown admits exactly the same sample days as the reader’s inclusive filter',async()=>{
  const days=['0001-01-01','1999-12-31','2000-01-01','2024-02-28','2024-02-29','2024-03-01','2025-01-01','9999-12-31',null];
  const indexed=await Promise.all(days.map(d=>buildSearchTags([],d)));
  for(const from of days)for(const to of days){
    if((!from&&!to)||(from&&to&&from>to))continue;
    const p=new URLSearchParams();if(from)p.set('from',from);if(to)p.set('to',to);
    const [tags]=await singleBatch(noticeFilters(p,[]),[]);
    assert.ok(tags.length<=100&&tags.join('').length<=700);
    days.forEach((d,i)=>assert.equal(tags.some(t=>indexed[i].includes(t)),!!(d&&(!from||d>=from)&&(!to||d<=to)),JSON.stringify({d,from,to})));
  }
});

test('all actual memberships are searchable and an incompatible filter is rejected',async()=>{
  const sources=[{siteId:'dept1',id:'a'},{siteId:'dept2',id:'b'}];
  const tags=await buildSearchTags(sources.map(s=>({siteId:s.siteId,sourceId:s.id})),'2026-11-05');
  for(const tag of tags)assert.match(tag,/^[a-z0-9_-]{1,32}$/,'must pass the provider’s registration character rules');
  const filters=noticeFilters(new URLSearchParams({site:'dept2',source:'b'}),sources);
  assert.ok((await singleBatch(filters,sources)).every(g=>g.some(t=>tags.includes(t))));
  assert.ok(noticeFilters(new URLSearchParams({site:'dept1',source:'b'}),sources).error);
  assert.ok(noticeFilters(new URLSearchParams({from:'2025-02-29'}),sources).error);
});

test('repeated sources are deduplicated into one any-of tag group',async()=>{
  const sources=[{siteId:'dept1',id:'a'},{siteId:'dept2',id:'b'},{siteId:'dept1',id:'c'}];
  const filters=noticeFilters(new URLSearchParams('source=a&source=b&source=a&source=&source=b'),sources);
  assert.deepEqual(filters.sourceIds,['a','b']);
  assert.equal(filters.source,'a');
  const expected=await Promise.all(['a','b'].map(sourceId=>buildSearchTags([{sourceId}],null)));
  assert.deepEqual(await singleBatch(filters,sources),[expected.map(tags=>tags[0])]);
});

test('every non-empty source is validated before the filter can widen',async()=>{
  const sources=[{siteId:'dept1',id:'a'},{siteId:'dept2',id:'b'}];
  for(const query of ['source=a&source=missing','source=&source=missing','source=a&source=%20']){
    assert.equal(noticeFilters(new URLSearchParams(query),sources).error,'未知来源',query);
  }
  const blank=noticeFilters(new URLSearchParams('source=&source='),sources);
  assert.deepEqual(blank.sourceIds,[]);
  assert.deepEqual(await singleBatch(blank,sources),[]);
});

test('site constraints apply to every repeated source without changing old rejections',async()=>{
  const sources=[{siteId:'dept1',id:'a'},{siteId:'dept2',id:'b'},{siteId:'dept1',id:'c'}];
  const filters=noticeFilters(new URLSearchParams('site=dept1&source=a&source=c&source=a&from=2026-01-01&to=2026-01-02'),sources);
  assert.deepEqual(filters.sourceIds,['a','c']);
  const groups=await singleBatch(filters,sources);
  assert.deepEqual(groups.slice(0,2).map(group=>group.length),[1,2]);
  assert.equal(groups.length,3);
  assert.ok(groups[2].length>0);
  assert.equal(noticeFilters(new URLSearchParams('site=dept1&source=a&source=b'),sources).error,'部门与栏目不匹配');
  assert.equal(noticeFilters(new URLSearchParams('site=dept1&source=a&source=missing'),sources).error,'未知来源');
});

test('31 source tags stay unchanged while a complete site replaces 32 source tags exactly',async()=>{
  const sources=Array.from({length:32},(_,i)=>({siteId:'dept',id:'c'+i}));
  const params=ids=>{
    const query=new URLSearchParams();for(const id of ids)query.append('source',id);return query;
  };
  const exact=noticeFilters(params(sources.slice(0,31).map(s=>s.id)),sources);
  const [tags]=await singleBatch(exact,sources);
  assert.equal(tags.length,31);
  assert.equal(tags.join('').length,682);
  const complete=noticeFilters(params(sources.map(s=>s.id)),sources);
  assert.deepEqual(complete.sourceIds,sources.map(s=>s.id));
  const siteTag=(await buildSearchTags([{siteId:'dept'}],null))[0];
  assert.deepEqual(await singleBatch(complete,sources),[[siteTag]]);
  assert.deepEqual(await singleBatch({...complete,site:'dept'},sources),[[siteTag]]);
});

test('complete sites and remaining source tags form an exact compact union',async()=>{
  const sources=[
    ...Array.from({length:31},(_,i)=>({siteId:'full',id:'f'+i})),
    {siteId:'partial',id:'p1'},{siteId:'partial',id:'p2'},
  ];
  const query=new URLSearchParams();
  for(const source of sources.slice(0,32))query.append('source',source.id);
  const filters=noticeFilters(query,sources);
  assert.equal(filters.sourceIds.length,32);
  const siteTag=(await buildSearchTags([{siteId:'full'}],null))[0];
  const sourceTag=(await buildSearchTags([{sourceId:'p1'}],null))[0];
  assert.deepEqual(await singleBatch(filters,sources),[[siteTag,sourceTag]]);
});

test('oversized partial sites retain every column and apply the site and date to every request',async()=>{
  const sources=Array.from({length:33},(_,i)=>({siteId:'dept',id:'c'+i}));
  const selected=sources.slice(0,32),query=new URLSearchParams({site:'dept',from:'2026-08-31'});
  for(const source of selected)query.append('source',source.id);
  const filters=noticeFilters(query,sources);
  assert.deepEqual(filters.sourceIds,selected.map(s=>s.id));
  const siteTag=(await buildSearchTags([{siteId:'dept'}],null))[0];
  const batches=await searchTagBatches(filters,sources);
  assert.deepEqual(batches.map(batch=>batch[1].length),[31,1]);
  assert.deepEqual(batches.flatMap(batch=>batch[1]).sort(),await buildSearchTags(selected.map(s=>({sourceId:s.id})),null));
  for(const [sites,columns,days] of batches){
    assert.deepEqual(sites,[siteTag]);
    assert.ok(columns.join('').length<=700);
    assert.ok(days.length>0);
    assert.deepEqual(days,batches[0][2]);
  }
  const {clauses,bindings}=noticeWhere(filters,'a.published_at',true);
  assert.match(clauses[0],/a\.source_id IN .*OR EXISTS\(SELECT 1 FROM article_sources member/);
  assert.deepEqual(bindings.slice(0,2),[JSON.stringify(filters.sourceIds),JSON.stringify(filters.sourceIds)]);
  const many=Array.from({length:57},(_,i)=>({siteId:'site'+i%5,id:'c'+i}));
  const allQuery=new URLSearchParams();for(const source of many)allQuery.append('source',source.id);
  const all=noticeFilters(allQuery,many);
  assert.equal(all.sourceIds.length,57);
  const [siteTags]=await singleBatch(all,many);
  assert.equal(siteTags.length,5);
  assert.ok(siteTags.join('').length<=700);
});

test('more than two batches retain exact cross-site membership and dates',async()=>{
  const sources=Array.from({length:65},(_,i)=>({siteId:'dept'+i,id:'c'+i}));
  const params=new URLSearchParams({from:'2026-03-01',to:'2026-03-01'});
  for(const source of sources.slice(0,64))params.append('source',source.id);
  const filters=noticeFilters(params,sources);
  assert.deepEqual(filters.sourceIds,sources.slice(0,64).map(s=>s.id));
  const batches=await searchTagBatches(filters,sources);
  assert.deepEqual(batches.map(batch=>batch[0].length),[31,31,2]);
  assert.deepEqual(batches.flatMap(batch=>batch[0]).sort(),await buildSearchTags(filters.sourceIds.map(sourceId=>({sourceId})),null));
  for(const [,dates] of batches){
    assert.equal(dates.length,1);
    assert.match(dates[0],/^d-/);
  }
  const {bindings}=noticeWhere(filters,'a.published_at',true);
  assert.deepEqual(JSON.parse(bindings[0]),filters.sourceIds);
});
