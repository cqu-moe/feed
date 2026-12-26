import {createBailianClient} from './bailian-client.mjs';
import {searchTagBatches} from './bailian-filters.mjs';
import {lookupSearchDocuments} from './bailian-sync.mjs';
import {articlePageSize,linkedTitleCards,relatedArticleCards,relatedCandidateLimit} from './article-read-queries.mjs';
import {json} from './utils.mjs';

const clean=text=>text.replace(/^#{1,6}\s+.*$/gm,'').replace(/\s+/gu,' ').trim();
const normalized=text=>text.normalize('NFKC').replace(/\s+/gu,'').toLowerCase();

async function sourceLink(env,doc,content,quote){
  if(!/^attachment-\d+\.pdf$/.test(doc.filename??''))return {label:doc.label,href:null};
  const revision=doc.revisionId?'revisions/'+encodeURIComponent(doc.revisionId)+'/':'';
  const href='/reader/'+encodeURIComponent(doc.articleId)+'/'+revision+doc.filename;
  if(doc.evidenceKey){
    // A Markdown section/page number from the provider is not an original PDF page.
    const needle=normalized(content);
    if(needle.length>=2){
      const object=await env.ARCHIVE.get(doc.evidenceKey).catch(()=>null);
      if(object){
        const pages=await object.json().catch(()=>[]);
        if(Array.isArray(pages)){
          const candidates=pages.filter(p=>Number.isSafeInteger(p?.number)&&p.number>0&&typeof p.text==='string')
            .map(p=>({number:p.number,text:normalized(p.text)}));
          // A chunk can cross a page boundary while its displayed excerpt is wholly on one page.
          for(const exact of new Set([needle,normalized(quote)])){
            if(exact.length<2)continue;
            const matches=candidates.filter(p=>p.text.includes(exact));
            if(matches.length===1)return {label:doc.label+' · 第 '+matches[0].number+' 页',href:href+'?page='+matches[0].number};
          }
        }
      }
    }
  }
  return {label:doc.label,href};
}

function excerpt(content,query){
  const at=content.toLowerCase().indexOf(query.toLowerCase());
  const start=Math.max(0,at-64),end=start+220;
  const quote=content.slice(start,end);
  return {quote,display:(start?'…':'')+quote+(end<content.length?'…':'')};
}

// The provider ranks within each request, without a comparable cross-query
// score. All batches share one candidate window and one D1 eligibility check.
export function mergeRankedHits(batches){
  const hits=new Map();
  const ranks=Math.max(...batches.map(batch=>batch.length));
  for(let rank=0;rank<ranks;rank++){
    for(const batch of batches){
      const hit=batch[rank];
      if(!hit||hits.has(hit.fileId)||!hit.content.trim())continue;
      hits.set(hit.fileId,hit);
      if(hits.size===relatedCandidateLimit)return hits;
    }
  }
  return hits;
}

let cooldownUntil=0; // Per Worker isolate; distributed quota is enforced by the provider.
const searchIntervalMs=1_000; // Standard tier: pace the batches of one user search at 1 QPS.

async function searchCandidates(client,query,batches){
  const ranked=[];
  let nextStart=0;
  for(const tagGroups of batches){
    const wait=nextStart-Date.now();
    if(wait>0)await new Promise(resolve=>setTimeout(resolve,wait));
    if(Date.now()<cooldownUntil)throw new Error('Cooling down');
    nextStart=Date.now()+searchIntervalMs;
    const hits=await client.search({query,tagGroups});
    ranked.push(hits.slice(0,relatedCandidateLimit));
  }
  return mergeRankedHits(ranked);
}

// Rank only eligible notices using the title the reader will see. Keep the
// first matching file and the merged retrieval order within each group.
function rankNotices(query,hits,docs,cards){
  const byFile=new Map(docs.map(d=>[d.fileId,d]));
  const byArticle=new Map(cards.map(c=>[c.id,c]));
  const needle=normalized(query);
  const titleMatches=[],others=[];
  for(const hit of hits.values()){
    const doc=byFile.get(hit.fileId),card=doc&&byArticle.get(doc.articleId);
    if(!card)continue;
    const group=normalized(card.title).includes(needle)?titleMatches:others;
    group.push({hit,doc,card});
    byArticle.delete(card.id);
  }
  return titleMatches.concat(others);
}

export async function bailianSearch(env,query,filters,sources){
  const linked=await linkedTitleCards(env,filters,query);
  const results=articles=>json({articles,total:articles.length,page:1,pageSize:articlePageSize,searchKind:'related'});
  if(linked.length===articlePageSize)return results(linked);
  const batches=await searchTagBatches(filters,sources);
  try{
    const hits=await searchCandidates(createBailianClient(env),query,batches);
    const docs=await lookupSearchDocuments(env,[...hits.keys()]);
    const cards=await relatedArticleCards(env,filters,[...new Set(docs.map(d=>d.articleId))]);
    const articles=[...linked];
    // Rank before truncation. Read evidence only for the final page, keeping
    // title priority and provider order even when R2 finishes out of order.
    const matches=rankNotices(query,hits,docs,cards).slice(0,articlePageSize-linked.length);
    const concurrency=4;
    for(let i=0;i<matches.length;i+=concurrency){
      articles.push(...await Promise.all(matches.slice(i,i+concurrency).map(async({hit,doc,card})=>{
        const content=clean(hit.content)||hit.content.trim();
        const {quote,display}=excerpt(content,query);
        return {...card,excerpt:display,match:await sourceLink(env,doc,content,quote)};
      })));
    }
    console.info(JSON.stringify({event:'bailian_search',outcome:'ok',results:articles.length}));
    return results(articles);
  }catch(e){
    if(e?.status===429)cooldownUntil=Date.now()+searchIntervalMs;
    console.info(JSON.stringify({event:'bailian_search',outcome:e?.status===429?'rate_limited':'unavailable'}));
    // Never log the submitted query, signed URLs or returned document fragments.
    if(linked.length&&batches.length===1)return results(linked);
    return json({error:'通知搜索暂时不可用，可以按条件浏览或稍后重试'},503);
  }
}
