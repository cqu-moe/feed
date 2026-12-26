import assert from 'node:assert/strict';
import {readdirSync,readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {linkedTitleCards,relatedArticleCards,versionedList} from '../worker/article-read-queries.mjs';

const noticeCount=150;
const idOf=index=>index.toString(16).padStart(24,'0');
const filters={sourceIds:[],from:'',to:''};

function fixture(t,status){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const migrations=new URL('../migrations/',import.meta.url);
  for(const name of readdirSync(migrations).filter(name=>name.endsWith('.sql')).sort()){
    db.exec(readFileSync(new URL(name,migrations),'utf8'));
  }
  const insert=db.prepare(`INSERT INTO articles(id,source_id,url,title,published_at,discovered_at,status)
    VALUES (?,'jwc',?,?,?,'2025-01-01',?)`);
  for(let i=0;i<noticeCount;i++){
    const day=new Date(Date.UTC(2026,0,1+i)).toISOString().slice(0,10);
    insert.run(idOf(i),'https://school.test/'+i,'资助名单公示第 '+i+' 批',day,status);
  }

  // Record rows at the database boundary, before any caller can slice them.
  const rowsRead=[];
  const DB={batch:statements=>statements.map(statement=>statement.all()),prepare(sql){
    const statement=db.prepare(sql);
    return {bind(...args){
      return {
        first(){
          const row=statement.get(...args);
          rowsRead.push(row?1:0);
          return row??null;
        },
        all(){
          const results=statement.all(...args);
          rowsRead.push(results.length);
          return {results};
        },
      };
    }};
  }};
  return {env:{DB,SOURCE_MANAGEMENT_ENABLED:'true'},rowsRead};
}

test('linked title search reads one page from SQLite in publication order',async t=>{
  const {env,rowsRead}=fixture(t,'linked');
  const cards=await linkedTitleCards(env,filters,'资助名单公示');
  assert.deepEqual(rowsRead,[20]);
  assert.deepEqual(cards.map(card=>card.id),Array.from({length:20},(_,i)=>idOf(noticeCount-1-i)));
});

test('related search reads up to 100 eligible candidates and skips an empty lookup',async t=>{
  const {env,rowsRead}=fixture(t,'complete');
  const ids=Array.from({length:noticeCount},(_,i)=>idOf(i));
  assert.deepEqual(await relatedArticleCards(env,filters,[]),[]);
  const cards=await relatedArticleCards(env,filters,ids);
  assert.deepEqual(rowsRead,[100]);
  assert.deepEqual(cards.map(card=>card.id),ids.reverse().slice(0,100));
});

test('the versioned list counts matching rows and pages through the same selection',async t=>{
  const {env,rowsRead}=fixture(t,'linked');
  const page=await versionedList(env,filters,'',8);
  assert.equal(page.total,noticeCount);
  assert.equal(page.page,8);
  assert.equal(page.pageSize,20);
  assert.deepEqual(page.articles.map(card=>card.id),Array.from({length:10},(_,i)=>idOf(9-i)));
  const filtered=await versionedList(env,filters,'资助名单公示第 14',1);
  assert.equal(filtered.total,11);
  assert.equal(filtered.articles.length,11);
  assert.deepEqual(rowsRead,[1,10,1,11]);
});
