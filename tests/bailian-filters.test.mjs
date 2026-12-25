import assert from 'node:assert/strict';
import test from 'node:test';
import {noticeFilters,noticeWhere,buildSearchTags} from '../worker/bailian-filters.mjs';

test('range pushdown admits exactly the same sample days as the reader’s inclusive filter',async()=>{
  const days=['0001-01-01','1999-12-31','2000-01-01','2024-02-28','2024-02-29','2024-03-01','2025-01-01','9999-12-31',null];
  const indexed=await Promise.all(days.map(d=>buildSearchTags([],d)));
  for(const from of days)for(const to of days){
    if((!from&&!to)||(from&&to&&from>to))continue;
    const p=new URLSearchParams();if(from)p.set('from',from);if(to)p.set('to',to);
    const {tagGroups:[tags]}=await noticeFilters(p,[]);
    assert.ok(tags.length<=100&&tags.join('').length<=700);
    days.forEach((d,i)=>assert.equal(tags.some(t=>indexed[i].includes(t)),!!(d&&(!from||d>=from)&&(!to||d<=to)),JSON.stringify({d,from,to})));
  }
});

test('all actual memberships are searchable and an incompatible filter is rejected',async()=>{
  const sources=[{siteId:'dept1',id:'a'},{siteId:'dept2',id:'b'}];
  const tags=await buildSearchTags(sources.map(s=>({siteId:s.siteId,sourceId:s.id})),'2026-11-05');
  for(const tag of tags)assert.match(tag,/^[a-z0-9_-]{1,32}$/,'must pass the provider’s registration character rules');
  const filters=await noticeFilters(new URLSearchParams({site:'dept2',source:'b'}),sources);
  assert.ok(filters.tagGroups.every(g=>g.some(t=>tags.includes(t))));
  assert.ok((await noticeFilters(new URLSearchParams({site:'dept1',source:'b'}),sources)).error);
  assert.ok((await noticeFilters(new URLSearchParams({from:'2025-02-29'}),sources)).error);
});

test('repeated sources are deduplicated into one any-of tag group',async()=>{
  const sources=[{siteId:'dept1',id:'a'},{siteId:'dept2',id:'b'},{siteId:'dept1',id:'c'}];
  const filters=await noticeFilters(new URLSearchParams('source=a&source=b&source=a&source=&source=b'),sources);
  assert.deepEqual(filters.sourceIds,['a','b']);
  assert.equal(filters.source,'a');
  assert.equal(filters.tagGroups.length,1);
  const expected=await Promise.all(['a','b'].map(sourceId=>buildSearchTags([{sourceId}],null)));
  assert.deepEqual(filters.tagGroups[0],expected.map(tags=>tags[0]));
});

test('every non-empty source is validated before the filter can widen',async()=>{
  const sources=[{siteId:'dept1',id:'a'},{siteId:'dept2',id:'b'}];
  for(const query of ['source=a&source=missing','source=&source=missing','source=a&source=%20']){
    assert.equal((await noticeFilters(new URLSearchParams(query),sources)).error,'未知来源',query);
  }
  const blank=await noticeFilters(new URLSearchParams('source=&source='),sources);
  assert.deepEqual(blank.sourceIds,[]);
  assert.deepEqual(blank.tagGroups,[]);
});

test('site constraints apply to every repeated source without changing old rejections',async()=>{
  const sources=[{siteId:'dept1',id:'a'},{siteId:'dept2',id:'b'},{siteId:'dept1',id:'c'}];
  const filters=await noticeFilters(new URLSearchParams('site=dept1&source=a&source=c&source=a&from=2026-01-01&to=2026-01-02'),sources);
  assert.deepEqual(filters.sourceIds,['a','c']);
  assert.deepEqual(filters.tagGroups.slice(0,2).map(group=>group.length),[1,2]);
  assert.equal(filters.tagGroups.length,3);
  assert.ok(filters.tagGroups[2].length>0);
  assert.equal((await noticeFilters(new URLSearchParams('site=dept1&source=a&source=b'),sources)).error,'部门与栏目不匹配');
  assert.equal((await noticeFilters(new URLSearchParams('site=dept1&source=a&source=missing'),sources)).error,'未知来源');
});

test('31 source tags stay unchanged while a complete site replaces 32 source tags exactly',async()=>{
  const sources=Array.from({length:32},(_,i)=>({siteId:'dept',id:'c'+i}));
  const params=ids=>{
    const query=new URLSearchParams();for(const id of ids)query.append('source',id);return query;
  };
  const exact=await noticeFilters(params(sources.slice(0,31).map(s=>s.id)),sources);
  assert.equal(exact.tagGroups[0].length,31);
  assert.equal(exact.tagGroups[0].join('').length,682);
  const complete=await noticeFilters(params(sources.map(s=>s.id)),sources);
  assert.deepEqual(complete.sourceIds,sources.map(s=>s.id));
  const siteTag=(await buildSearchTags([{siteId:'dept'}],null))[0];
  assert.deepEqual(complete.tagGroups,[[siteTag]]);
});

test('complete sites and remaining source tags form an exact compact union',async()=>{
  const sources=[
    ...Array.from({length:31},(_,i)=>({siteId:'full',id:'f'+i})),
    {siteId:'partial',id:'p1'},{siteId:'partial',id:'p2'},
  ];
  const query=new URLSearchParams();
  for(const source of sources.slice(0,32))query.append('source',source.id);
  const filters=await noticeFilters(query,sources);
  assert.equal(filters.sourceIds.length,32);
  assert.equal(filters.tagGroups.length,1);
  const siteTag=(await buildSearchTags([{siteId:'full'}],null))[0];
  const sourceTag=(await buildSearchTags([{sourceId:'p1'}],null))[0];
  assert.deepEqual(filters.tagGroups[0],[siteTag,sourceTag]);
});

test('an oversized partial-site selection uses site recall while D1 keeps every selected source',async()=>{
  const sources=Array.from({length:33},(_,i)=>({siteId:'dept',id:'c'+i}));
  const selected=sources.slice(0,32),query=new URLSearchParams();
  for(const source of selected)query.append('source',source.id);
  const filters=await noticeFilters(query,sources);
  assert.deepEqual(filters.sourceIds,selected.map(s=>s.id));
  const siteTag=(await buildSearchTags([{siteId:'dept'}],null))[0];
  assert.deepEqual(filters.tagGroups,[[siteTag]]);
  const {clauses,bindings}=noticeWhere(filters,'a.published_at',true);
  assert.match(clauses[0],/a\.source_id IN .*OR EXISTS\(SELECT 1 FROM article_sources member/);
  assert.deepEqual(bindings.slice(0,2),[JSON.stringify(filters.sourceIds),JSON.stringify(filters.sourceIds)]);
  const many=Array.from({length:57},(_,i)=>({siteId:'site'+i%5,id:'c'+i}));
  const allQuery=new URLSearchParams();for(const source of many)allQuery.append('source',source.id);
  const all=await noticeFilters(allQuery,many);
  assert.equal(all.sourceIds.length,57);
  assert.equal(all.tagGroups[0].length,5);
  assert.ok(all.tagGroups[0].join('').length<=700);
});

test('more than 31 sites keep exact D1 membership and date filters without oversized recall groups',async()=>{
  const sources=Array.from({length:33},(_,i)=>({siteId:'dept'+i,id:'c'+i}));
  const params=new URLSearchParams({from:'2026-03-01',to:'2026-03-01'});
  for(const source of sources.slice(0,32))params.append('source',source.id);
  const filters=await noticeFilters(params,sources);
  assert.deepEqual(filters.sourceIds,sources.slice(0,32).map(s=>s.id));
  assert.equal(filters.tagGroups.length,1);
  assert.equal(filters.tagGroups[0].length,1);
  assert.match(filters.tagGroups[0][0],/^d-/);
  const {bindings}=noticeWhere(filters,'a.published_at',true);
  assert.deepEqual(JSON.parse(bindings[0]),filters.sourceIds);
});
