import { useLayoutEffect, useRef, type ReactElement } from 'react';
import {
  Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger, ThemeMenu,
} from '@cqu-moe/ui';
import { ArrowDown, ArrowRight, ArrowUp, Bell, ChevronDown, CircleHelp, Files, Search } from 'lucide-react';
import campusPost from './campus-post.webp';
import { useSearchParams } from 'react-router';
import { safeNext, usePageTitle } from './components';
import { connectFlight } from './landing-flight';
import './landing.css';

const questions = {
  account: ['谁可以阅读通知？', '使用已开通 Feed 访问权限的 CQU Moe 账号登录。登录后，在「全部来源」中可以查看已接入的学院、部门和栏目。'],
  search: ['只记得几个字，怎么找通知？', '输入关键词，搜索标题、正文和已建立索引的 PDF。可以在「全部来源」中同时勾选多个站点或栏目，再用发布日期缩小范围。'],
  archive: ['原网页修改后，还能找到之前的附件吗？', '打开通知的「历史版本」，选择之前保存的版本，就能查看当时成功存档的正文、原件和附件。具体要求以原站发布为准。'],
  delivery: ['怎样接收关注栏目的更新？', '在「我的订阅」中选择栏目，可以在采集到更新时收邮件，也可以每天收一封摘要，或将私有 RSS 链接添加到阅读器。'],
  changes: ['怎样更改或暂停订阅？', '在「我的订阅」中可以修改栏目、暂停或删除订阅。站点后续新增的栏目需要手动加入。'],
  rss: ['私有 RSS 链接可以分享吗？', '请勿分享。持有链接的人可以看到标题、摘要和版本链接，阅读完整正文和附件仍需登录。'],
};

const features = [
  { key: 'search', icon: Search, name: '跨站搜索', text: '同时选择多个学院和栏目，按关键词和发布日期查找通知。' },
  { key: 'archive', icon: Files, name: '原件与附件', text: '在线阅读 PDF，下载附件，也能回看通知修改前的版本。' },
  { key: 'delivery', icon: Bell, name: '订阅更新', text: '只接收关心的栏目更新，支持即时邮件、每日摘要和私有 RSS。' },
] as const;

function Help({ initial, children }: { initial: keyof typeof questions; children: ReactElement }) {
  const question = useRef<HTMLElement>(null);
  return <Dialog>
    <DialogTrigger asChild>{children}</DialogTrigger>
    <DialogContent className="fl-help" onOpenAutoFocus={event => {
      if (!question.current) return;
      event.preventDefault();
      question.current.focus();
    }}>
      <DialogHeader>
        <DialogTitle>常见问题</DialogTitle>
        <DialogDescription className="sr-only">了解登录、搜索、通知存档和订阅。</DialogDescription>
      </DialogHeader>
      <div>
        {Object.entries(questions).map(([key, [title, text]]) => (
          <details key={key} name="feed-questions" open={initial === key}>
            <summary ref={initial === key ? question : undefined}>
              {title}<ChevronDown aria-hidden="true" />
            </summary>
            <p>{text}</p>
            {key === 'delivery' && (
              <Button asChild variant="link"><a href="/auth/login?next=%2Fsubscriptions">登录并设置订阅<ArrowRight aria-hidden="true" /></a></Button>
            )}
          </details>
        ))}
      </div>
    </DialogContent>
  </Dialog>;
}

function CampusStamp() {
  return (
    <div className="fl-stamp" aria-hidden="true">
      <div className="fl-mount">
        <div className="fl-paper">
          <img width="1152" height="768" src={campusPost} alt="" fetchPriority="high" draggable={false} />
          <svg className="fl-postmark" viewBox="0 0 228 112" fill="none" stroke="currentColor" strokeWidth="1.8">
            <defs>
              <path id="postmark-top" d="M 135,56 a 37,37 0 0,1 74,0" />
              <path id="postmark-bottom" d="M 126,56 a 46,46 0 0,0 92,0" />
              <path id="postmark-wave" d="M 3,30 c 38,26 73,-24 108,0" />
            </defs>
            <use href="#postmark-wave" /><use href="#postmark-wave" y="12" />
            <use href="#postmark-wave" y="24" /><use href="#postmark-wave" y="36" />
            <circle cx="172" cy="56" r="52" strokeWidth="3" /><circle cx="172" cy="56" r="32" />
            <g fill="currentColor" stroke="none" textAnchor="middle">
              <text fontSize="14" letterSpacing="2.5"><textPath href="#postmark-top" startOffset="50%">CQU FEED</textPath></text>
              <text fontSize="12" letterSpacing="2"><textPath href="#postmark-bottom" startOffset="50%">CHONGQING</textPath></text>
              <circle cx="130" cy="56" r="2.3" /><circle cx="214" cy="56" r="2.3" />
            </g>
            <image href="/brand/logo-black.svg" x="153" y="37" width="38" height="38" />
          </svg>
        </div>
      </div>
      <div className="fl-launch">
        {Array.from({ length: 10 }, (_, index) => <i className="fl-trace" key={index} />)}
        <div className="fl-plane">
          <span className="fl-spine" /><span className="fl-wing-far" /><span className="fl-wing-near" />
        </div>
      </div>
    </div>
  );
}

function Envelope() {
  return (
    <div className="fl-envelope" aria-hidden="true">
      <div className="fl-liner" />
      <div className="fl-pocket" />
      <div className="fl-lid">
        <div className="fl-seal"><span /></div>
      </div>
    </div>
  );
}

export function LoginPage() {
  usePageTitle('登录');
  const [params] = useSearchParams();
  const next = safeNext(params.get('next'));

  return <FeedLanding loginHref={`/auth/login?next=${encodeURIComponent(next)}`} />;
}

function FeedLanding({ loginHref }: { loginHref: string }) {
  const page = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => connectFlight(page.current!), []);
  return (
    <div className="fl-page" id="landing-home" ref={page}>
      <a className="fl-skip" href="#landing-main">跳到正文</a>
      <header className="fl-header">
        <div className="fl-brand"><span aria-hidden="true" />CQU Feed</div>
        <Help initial="account">
          <Button variant="ghost" size="sm"><CircleHelp aria-hidden="true" />常见问题</Button>
        </Help>
        <ThemeMenu />
      </header>
      <main id="landing-main">
        <section className="fl-hero" aria-labelledby="feed-title">
          <div className="fl-intro">
            <h1 id="feed-title">重大通知存档</h1>
            <p>查找各学院和部门发布的通知，<br />回看历史版本，订阅你关心的栏目。</p>
            <Button asChild size="lg" className="fl-login">
              <a href={loginHref}>登录并开始阅读<ArrowRight aria-hidden="true" /></a>
            </Button>
            <p className="fl-access">使用已开通 Feed 权限的 CQU Moe 账号</p>
          </div>
          <CampusStamp />
        </section>
        <div className="fl-next">
          <a href="#landing-guide">了解功能 <ArrowDown aria-hidden="true" /></a>
        </div>
        <section className="fl-guide" id="landing-guide" aria-label="使用指南">
          <Envelope />
          <ul className="fl-features">
            {features.map(({ key, icon: Icon, name, text }) => (
              <li key={key}>
                <Icon aria-hidden="true" />
                <div>
                  <h2>
                    <Help initial={key}>
                      <Button variant="link" className="fl-topic">{name}<ArrowRight aria-hidden="true" /></Button>
                    </Help>
                  </h2>
                  <p>{text}</p>
                </div>
              </li>
            ))}
          </ul>
        </section>
      </main>
      <footer className="fl-footer">
        <a href="#landing-home"><ArrowUp aria-hidden="true" />回到顶部</a>
        <Button variant="outline" asChild><a href={loginHref}>进入通知列表<ArrowRight aria-hidden="true" /></a></Button>
      </footer>
    </div>
  );
}
