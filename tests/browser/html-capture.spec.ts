import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { test, expect } from '@playwright/test';
import { makePdf } from './fixtures';

test('capture distinguishes notice headings from navigation and footer titles',async({page})=>{
  const {articlePageOptions}=await import(pathToFileURL(resolve('worker/page-action.mjs')).href);
  const title='College Colloquium--Solving Convolution-type Integral Equations using Preconditioned Neural Operators';
  for(const [listed,heading,nav] of [
    [title,`<h2 class="tit">${title}</h2>`,''],
    [title,'','学术活动'],
    [title.slice(0,35),`<h2 class="tit">${title}</h2>`,'学术活动'],
    [title.slice(0,35),`<h1>${title}</h1>`,'学术活动'],
    [title.slice(0,35),`<div class="title">${title}</div>`,'学术活动'],
  ]){
    await page.setContent(`<title>${title}-重庆大学数学与统计学院</title>
      ${nav ? `<nav><span class="title">${nav}</span></nav>` : ''}
      <div class="detail-page">${heading}<div class="v_news_content">报告人及时间</div></div>
      <div class="bottom"><div class="title clearfix">关于我们</div></div>`);
    const args={title:listed,bundle:'throw Error("offline fixture")',options:{}};
    const report=await page.evaluate<{heading:string}>(articlePageOptions(args).actions[0].script);
    expect(report.heading).toBe(title);
  }
});

test('a short wrapper with an extensionless embedded PDF keeps its original and snapshot when packing fails',async({page})=>{
  const url='https://school.test/info/123', title='奖学金公示', bytes=makePdf([{text:'SCHOLARSHIP NOTICE'}]);
  await page.route('https://school.test/**',route=>route.request().url().endsWith('/file/42')
    ? route.fulfill({contentType:'application/pdf',body:bytes})
    : route.fulfill({contentType:'text/html; charset=utf-8',body:
      `<title>${title}</title><article><a type="application/pdf" href="/file/42">名单</a><object type="application/pdf" data="/file/42"></object></article>`}));
  await page.goto(url,{waitUntil:'domcontentloaded'});
  const {articlePageOptions}=await import(pathToFileURL(resolve('worker/page-action.mjs')).href);
  const args={title,url,id:'1234567890abcdef12345678',bundle:'throw Error("fixture: offline pack unavailable")',options:{}};
  const report=await page.evaluate<{bodyRecognized:boolean;attachmentCandidates:unknown[];artifacts:{name:string;base64:string}[]}>(articlePageOptions(args).actions[0].script);
  expect(report.bodyRecognized).toBe(true);
  expect(report.attachmentCandidates).toMatchObject([{url:'https://school.test/file/42',role:'body-pdf'}]);
  const artifact=(name:string)=>Buffer.from(report.artifacts.find((a:{name:string})=>a.name===name)!.base64,'base64');
  expect(artifact('attachment-1.pdf')).toEqual(bytes);
  const snapshot=artifact('offline.html').toString();
  expect(snapshot).toContain('data-feed-pdf="attachment-1.pdf"');
  expect(snapshot).toContain('部分图片或样式未能离线保存');
});
