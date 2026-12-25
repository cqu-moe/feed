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

async function rankedMatches(env,client,query,filters,tagGroups){
  const hits=(await client.search({query,tagGroups})).slice(0,relatedCandidateLimit);
  const docs=await lookupSearchDocuments(env,[...new Set(hits.map(h=>h.fileId))]);
  const byFile=new Map(docs.map(d=>[d.fileId,d]));
  const cards=await relatedArticleCards(env,filters,[...new Set(docs.map(d=>d.articleId))]);
  const byArticle=new Map(cards.map(c=>[c.id,c]));
  const matches=[];
  for(const hit of hits){
    const doc=byFile.get(hit.fileId),card=doc&&byArticle.get(doc.articleId);
    if(!card)continue;
    const content=clean(hit.content)||hit.content.trim();
    if(!content)continue;
    matches.push({card,doc,content});
    byArticle.delete(doc.articleId);
    if(matches.length===articlePageSize)break;
  }
  return matches;
}

// The provider ranks within each request, without a comparable cross-query
// score. Take one rank at a time so a full first batch cannot hide later ones.
function* mergeRanks(batches){
  const seen=new Set();
  const ranks=Math.max(...batches.map(batch=>batch.length));
  for(let rank=0;rank<ranks;rank++){
    for(const batch of batches){
      const match=batch[rank];
      if(!match||seen.has(match.card.id))continue;
      seen.add(match.card.id);
      yield match;
    }
  }
}

let cooldownUntil=0; // Per Worker isolate; distributed quota is enforced by the provider.
export async function bailianSearch(env,query,filters,sources){
  const linked=await linkedTitleCards(env,filters,query);
  const results=articles=>json({articles,total:articles.length,page:1,pageSize:articlePageSize,searchKind:'related'});
  if(linked.length===articlePageSize)return results(linked);
  const batches=await searchTagBatches(filters,sources);
  try{
    if(Date.now()<cooldownUntil)throw new Error('Cooling down');
    const client=createBailianClient(env);
    const ranked=[];
    const concurrency=2;
    for(let i=0;i<batches.length;i+=concurrency){
      ranked.push(...await Promise.all(batches.slice(i,i+concurrency)
        .map(groups=>rankedMatches(env,client,query,filters,groups))));
    }
    const articles=[...linked];
    for(const {doc,card,content} of mergeRanks(ranked)){
      const {quote,display}=excerpt(content,query);
      const match=await sourceLink(env,doc,content,quote);
      articles.push({...card,excerpt:display,match});
      if(articles.length===articlePageSize)break;
    }
    console.info(JSON.stringify({event:'bailian_search',outcome:'ok',results:articles.length}));
    return results(articles);
  }catch(e){
    if(e?.status===429)cooldownUntil=Date.now()+1_000;
    console.info(JSON.stringify({event:'bailian_search',outcome:e?.status===429?'rate_limited':'unavailable'}));
    // Never log the submitted query, signed URLs or returned document fragments.
    if(linked.length&&batches.length===1)return results(linked);
    return json({error:'通知搜索暂时不可用，可以按条件浏览或稍后重试'},503);
  }
}
