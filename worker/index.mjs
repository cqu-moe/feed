import {themeInitScript} from '@cqu-moe/theme';
import {Buffer} from 'node:buffer';
import {session,authRoute} from './auth.mjs';
import {bridgeRoute} from './bridge.mjs';
import {runBailianSync} from './bailian-sync.mjs';
import {apiRoute,readHome} from './api.mjs';
import {internalRoute} from './internal.mjs';
import {subscriptionsRoute} from './subscriptions.mjs';
import {rssRoute} from './rss.mjs';
import {createMail} from './notification-mail.mjs';
import {json,encoder,cleanError} from './utils.mjs';
import {resumePdfOcr} from './pdf-ocr.mjs';
import {createSources} from './sources.mjs';
import {createTaskRuntime,handleFeedJobs} from './task-runtime.mjs';
import {launchOutboxId} from './task-statements.mjs';
import {createArchiveRecheck} from './archive-recheck.mjs';
import {captureFeedPipelineSummaries} from './telemetry.mjs';
export {FeedIngest} from './workflow.mjs';
export {PdfOcrWorkflow} from './pdf-ocr.mjs';
export {CaptureWorkflow} from './capture-workflow.mjs';
export {DiscoveryWorkflow} from './discovery-workflow.mjs';
export {ArchiveOcrWorkflow} from './archive-ocr-workflow.mjs';
export {FeedBrowser} from '../crawler/worker.mjs';

export default {
  async scheduled(controller,env,ctx){
    const sources=createSources(env);
    const jobs=[];
    if(controller.cron==='0 0 * * *'){
      jobs.push(env.ARCHIVE_VERSIONS_ENABLED==='true'?createTaskRuntime(env).recover():resumePdfOcr(env));
    }
    if(controller.cron==='0 * * * *'&&env.TASK_RUNTIME_ENABLED==='true'){
      jobs.push((async()=>{
        const runtime=createTaskRuntime(env);
        let scheduled;
        do{
          ({scheduled}=await sources.scheduleDue({scheduledTime:controller.scheduledTime}));
          for(const taskId of scheduled){
            await runtime.dispatchOutbox(await launchOutboxId(taskId,1)).catch(()=>false);
          }
        }while(scheduled.length===100);
      })());
      if(env.ARCHIVE_VERSIONS_ENABLED==='true')jobs.push(createArchiveRecheck(env).scheduleDue());
    }
    if(controller.cron==='*/5 * * * *'&&env.BAILIAN_SEARCH_WRITES==='true')jobs.push(runBailianSync(env));
    if(controller.cron==='*/5 * * * *'&&env.TASK_RUNTIME_ENABLED==='true'){
      jobs.push(createTaskRuntime(env).recover());
      jobs.push(captureFeedPipelineSummaries(env,ctx).catch(()=>{}));
    }
    if(controller.cron==='*/5 * * * *'&&env.MAIL_ENABLED==='true'){
      jobs.push(createMail(env,{lifecycle:ctx}).recover().then(()=>createTaskRuntime(env).dispatchDueOutbox()));
    }
    ctx.waitUntil(Promise.all(jobs));
  },
  async queue(batch,env,ctx){await handleFeedJobs(batch,env,{lifecycle:ctx});},
  async fetch(request,env,ctx){
    const url=new URL(request.url);
    try{
      if(url.pathname==='/health')return json({ok:true,service:'cqu-feed'});
      const rss=await rssRoute(request,env);if(rss)return rss;
      const bridge=await bridgeRoute(request,env);if(bridge)return bridge;
      if(url.pathname.startsWith('/internal/')){
        return await internalRoute(request,env,ctx);
      }
      const auth=await authRoute(request,env);if(auth)return auth;
      if(url.pathname.startsWith('/api/')){
        const isSession=url.pathname==='/api/session';
        const home=isSession&&request.method==='GET'&&url.searchParams.get('view')==='home';
        const shell=isSession&&request.method==='GET'&&request.headers.get('X-Feed-View')==='shell';
        const started=Date.now();
        const state=await session(request,env,{includeAccount:isSession&&!home&&!shell});
        const authorized=Date.now();
        if(state.error==='unavailable')return json({error:'认证服务暂时不可用，请稍后重试'},503);
        if(isSession){
          // A failed optional read must not turn a valid login into an auth
          // error. The client can still retry list and sources independently.
          if(home&&state.authenticated&&state.entitled&&env.ARCHIVE_READS_ENABLED==='true'){
            try{state.home=await readHome(env);}
            catch(error){console.warn(JSON.stringify({event:'home_read_failed',error:cleanError(error)}));}
          }
          return timed(json(state),started,authorized);
        }
        const subscriptions=await subscriptionsRoute(request,env,state);if(subscriptions)return subscriptions;
        if(!state.authenticated)return json({error:'请先登录'},401);
        if(!state.entitled)return json({error:'需要 feed.access 权益'},403);
        return timed(await apiRoute(request,env,{admin:state.admin===true}),started,authorized);
      }
      const response=await env.ASSETS.fetch(request),headers=new Headers(response.headers);
      if(headers.get('Content-Type')?.includes('text/html')){
        const hash=Buffer.from(await crypto.subtle.digest('SHA-256',encoder.encode(themeInitScript))).toString('base64');
        const reader=url.pathname.startsWith('/reader/');
        headers.set('Content-Security-Policy',`default-src 'self'; script-src 'self' https://p.cqu.moe 'sha256-${hash}'${reader?" 'wasm-unsafe-eval'":''}; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' https://p.cqu.moe; frame-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; worker-src 'self'; frame-ancestors ${reader?"'self'":"'none'"}`);
        headers.set('Cache-Control','no-cache');
        if(url.pathname==='/'&&!url.search&&request.method==='GET'){
          headers.append('Link','</api/session?view=home>; rel=preload; as=fetch; crossorigin=anonymous');
        }
      }else if(response.status===200&&/^\/assets\/[\w.-]+-[\w-]{8}\.(?:m?js|css|svg|webp)$/.test(url.pathname)){
        headers.set('Cache-Control','public, max-age=31536000, immutable');
      }
      headers.set('Referrer-Policy','strict-origin-when-cross-origin');headers.set('X-Content-Type-Options','nosniff');
      return new Response(response.body,{status:response.status,headers});
    }catch(error){console.error(JSON.stringify({event:'request_failed',path:url.pathname,error:cleanError(error)}));return json({error:'服务暂时不可用，请稍后重试'},503);}
  },
};

function timed(response,started,authorized){
  response.headers.set('Server-Timing',`auth;dur=${authorized-started}, read;dur=${Date.now()-authorized}`);
  return response;
}
