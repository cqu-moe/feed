import { useLayoutEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from 'react-router/dom';
import {
  createBrowserRouter,
  isRouteErrorResponse,
  Link,
  NavLink,
  Outlet,
  redirect,
  useLocation,
  useLoaderData,
  useNavigate,
  useRouteError,
  useRouteLoaderData,
  type LoaderFunctionArgs,
  type RouteObject,
  type ShouldRevalidateFunction,
} from 'react-router';
import {
  AppShell,
  Button,
  ContentContainer,
  PageHeader,
  PageState,
  ThemeMenu,
  ThemeProvider,
  Toaster,
  toast,
} from '@cqu-moe/ui';
import { BellPlus, House, RefreshCw, UserRound } from 'lucide-react';
import { parseArticleDetail, parseSession, requestJson, type Session } from './api';
import { AccessDeniedState, AdminDeniedState, FeedBrand, LoginRequiredState, LogoutButton, safeNext, usePageTitle } from './components';
import { isRecord } from '../shared/json-record.mjs';
import { LoadingFeed } from './loading-feed';
import {
  initFeedTelemetry,
  markFeedSessionReady,
  resetFeedTelemetryIdentity,
  syncFeedIdentity,
  syncFeedReplay,
} from './telemetry';
import '@cqu-moe/theme/styles.css';
import '@cqu-moe/ui/styles.css';
import './styles.css';
import { ArticlesPage } from './notices';

async function pdfRoute() {
  const { default: PdfReader } = await import('./pdf-reader');
  return { element: <><TelemetryRoute /><PdfReader /></> };
}

type RootLoader = { session: Session; home?: { key: string; data: unknown } };
const shell = { headers: { 'X-Feed-View': 'shell' } };
const accountPath = /^\/account\/*$/i;

function confirmSession(session: Session, startedAt: number): void {
  // The parent already owns session events for embedded readers. Start
  // recording dependencies only once a top-level session is confirmed.
  if (window.self !== window.top && window.location.pathname.startsWith('/reader/')) return;
  void initFeedTelemetry();
  syncFeedIdentity(session.authenticated ? session.user?.id ?? null : null);
  if (session.authenticated) {
    markFeedSessionReady(session.entitled, Math.max(0, Math.round(performance.now() - startedAt)));
  }
}

function loginRedirect(request: Request) {
  // A loader can redirect before the browser has committed the destination.
  const { pathname, search } = new URL(request.url);
  return `/login?next=${encodeURIComponent(pathname + search)}`;
}

async function loadAuthenticatedSession({ request }: LoaderFunctionArgs): Promise<RootLoader> {
  const startedAt = performance.now();
  const { pathname, search } = new URL(request.url);
  const home = pathname === '/' && !search;
  const result = await requestJson(home ? '/api/session?view=home' : '/api/session', value => {
    const session = parseSession(value);
    return {
      session,
      home: home && session.entitled
        ? { key: crypto.randomUUID(), data: isRecord(value) ? value.home : undefined }
        : undefined,
    };
  }, {
    signal: request.signal,
    headers: accountPath.test(pathname) || home ? {} : shell.headers,
  });
  if (!result.ok) throw new Response(null, { status: result.status || 503 });
  if (!result.data.session.authenticated) throw redirect(loginRedirect(request));
  confirmSession(result.data.session, startedAt);
  return result.data;
}

// On a click in the mounted list, start the live, authorized read alongside
// the detail chunk. Direct entries still wait for session refresh to finish.
function openNotice({ request, params }: LoaderFunctionArgs) {
  const id = params.id;
  if (window.location.pathname !== '/' || !id || new URL(request.url).search) return null;
  // React Router can abort before mount. After that the page owns cancellation.
  const controller = new AbortController();
  request.signal.addEventListener('abort', () => controller.abort(), { once: true, signal: controller.signal });
  return {
    id, controller, startedAt: performance.now(),
    result: requestJson('/api/articles/' + encodeURIComponent(id), parseArticleDetail, {
      signal: controller.signal, headers: { 'X-Feed-View': 'detail' },
    }),
  };
}

async function loadProtectedSession({ request }: LoaderFunctionArgs): Promise<RootLoader> {
  const startedAt = performance.now();
  const result = await requestJson('/api/session', parseSession, shell);
  if (!result.ok) throw new Response(null, { status: result.status });
  if (!result.data.authenticated) throw redirect(loginRedirect(request));
  confirmSession(result.data, startedAt);
  if (!result.data.entitled) {
    const { pathname, search } = new URL(request.url);
    throw redirect(`/access?returnTo=${encodeURIComponent(pathname + search)}`);
  }
  return { session: result.data };
}

async function loadAdminSession({ request }: LoaderFunctionArgs): Promise<RootLoader> {
  const startedAt = performance.now();
  const result = await requestJson('/api/session', parseSession, shell);
  if (!result.ok) throw new Response(null, { status: result.status });
  if (!result.data.authenticated) throw redirect(loginRedirect(request));
  confirmSession(result.data, startedAt);
  if (!result.data.admin) throw new Response(null, { status: 403 });
  return { session: result.data };
}

async function loadLogin({ request }: LoaderFunctionArgs) {
  const startedAt = performance.now();
  const result = await requestJson('/api/session', parseSession, shell);
  if (!result.ok) return null;
  if (!result.data.authenticated) return null;
  confirmSession(result.data, startedAt);
  const next = safeNext(new URL(request.url).searchParams.get('next'));
  if (!result.data.entitled && !(result.data.admin && next.startsWith('/admin/'))) throw redirect('/account');
  throw redirect(next);
}

async function loadAccess({ request }: LoaderFunctionArgs) {
  const startedAt = performance.now();
  const result = await requestJson('/api/session', parseSession, shell);
  if (!result.ok) throw new Response(null, { status: result.status });
  if (!result.data.authenticated) throw redirect(loginRedirect(request));
  confirmSession(result.data, startedAt);
  if (result.data.entitled) {
    throw redirect(safeNext(new URL(request.url).searchParams.get('returnTo')));
  }
  return { session: result.data };
}

// Search, revision and page changes fetch their own authorized resources.
// Recheck the session on entry, explicit revalidation and mutations as usual.
const revalidateSession: ShouldRevalidateFunction = ({
  currentUrl, nextUrl, formMethod, defaultShouldRevalidate,
}) => {
  const path = currentUrl.pathname;
  if (accountPath.test(nextUrl.pathname) && !accountPath.test(path)) return true;
  // A new visit must not reuse the previous home's private loader data.
  if (path !== '/' && nextUrl.pathname === '/' && !nextUrl.search) return true;
  if (!formMethod && ((path === '/' && nextUrl.pathname.startsWith('/articles/'))
    || (path.startsWith('/articles/') && nextUrl.pathname === '/'))) return false;
  if (!formMethod && path === nextUrl.pathname && currentUrl.search !== nextUrl.search
    && (path === '/' || path.startsWith('/articles/') || path.startsWith('/reader/'))) return false;
  return defaultShouldRevalidate;
};

function NoticeListRoute() {
  const { session, home } = useRouteLoaderData('feed-root') as RootLoader;
  if (!session.entitled) return <AccessDeniedState />;
  // Reset list state on a fresh home response, never on individual filter edits.
  return <ArticlesPage key={home?.key} entry={home?.data} />;
}

function Layout() {
  const { session } = useLoaderData() as RootLoader;
  const navigate = useNavigate();
  const [loggingOut, setLoggingOut] = useState(false);

  async function logout() {
    if (loggingOut) return;
    setLoggingOut(true);
    const result = await requestJson('/auth/logout', () => null, { method: 'POST' });
    setLoggingOut(false);
    if (!result.ok && result.status !== 401) {
      toast.error('退出失败，请稍后重试。');
      return;
    }
    resetFeedTelemetryIdentity();
    navigate('/login', { replace: true });
  }

  return (
    <AppShell
      brand={<FeedBrand />}
      utilities={
        <div className="feed-shell-utilities">
          <LogoutButton session={session} busy={loggingOut} onLogout={logout} />
          <ThemeMenu />
        </div>
      }
      navigation={
        <>
          <NavLink to="/" end>
            <House aria-hidden="true" />
            通知
          </NavLink>
          <NavLink to="/sources">
            <RefreshCw aria-hidden="true" />
            采集状态
          </NavLink>
          <NavLink to="/subscriptions">
            <BellPlus aria-hidden="true" />
            我的订阅
          </NavLink>
          <NavLink to="/account">
            <UserRound aria-hidden="true" />
            账户
          </NavLink>
          {session.admin && (
            <NavLink to="/admin/tasks">
              <RefreshCw aria-hidden="true" />
              管理
            </NavLink>
          )}
        </>
      }
    >
      <TelemetryRoute />
      <ContentContainer width="standard">
        <Outlet />
      </ContentContainer>
    </AppShell>
  );
}

function TelemetryRoute() {
  const location = useLocation();
  useLayoutEffect(() => {
    syncFeedReplay(location);
  }, [location]);
  return null;
}

function RouteError() {
  const error = useRouteError();
  const status = isRouteErrorResponse(error) ? error.status : 0;
  usePageTitle(status === 401 ? '登录已过期'
    : status === 403 ? (window.location.pathname.startsWith('/admin/') ? '需要管理员权限' : '没有访问权限')
    : status === 404 ? '未找到页面' : '页面加载失败');

  if (status === 401) return <LoginRequiredState />;
  if (status === 403 && window.location.pathname.startsWith('/admin/')) return <AdminDeniedState />;
  if (status === 403) return <AccessDeniedState />;

  return (
    <main className="feed-standalone-main">
      <div className="feed-standalone-card">
        <PageHeader title="页面加载失败" description="请稍后重试，或返回通知列表继续阅读。" />
        <PageState
          state={status === 404 ? 'not-found' : 'error'}
          title={status === 404 ? '未找到页面' : '暂时无法完成请求'}
          description={
            status === 404
              ? '这个地址没有对应的通知或页面。'
              : `请求失败${status ? `（HTTP ${status}）` : ''}，已采集内容不会因此丢失。`
          }
          action={
            <Button asChild variant="outline">
              <Link to="/">返回通知列表</Link>
            </Button>
          }
        />
      </div>
    </main>
  );
}

function NotFound() {
  usePageTitle('页面不存在');
  return (
    <>
      <PageHeader title="页面不存在" description="这个地址没有对应的通知或页面。" />
      <PageState
        state="not-found"
        title="未找到页面"
        description="请检查链接，或回到通知列表继续阅读。"
        action={
          <Button asChild variant="outline">
            <Link to="/">返回通知列表</Link>
          </Button>
        }
      />
    </>
  );
}

const routes: RouteObject[] = [
  {
    HydrateFallback: LoadingFeed,
    path: '/admin/tasks', loader: loadAdminSession,
    lazy: async () => {
      const { AdminTasksPage } = await import('./admin-tasks');
      return { element: <><TelemetryRoute /><AdminTasksPage /></> };
    },
    errorElement: <><TelemetryRoute /><RouteError /></>,
  },
  {
    HydrateFallback: LoadingFeed,
    path: '/admin/sources', loader: loadAdminSession,
    lazy: async () => {
      const { AdminSourcesPage } = await import('./admin-sources');
      return { element: <><TelemetryRoute /><AdminSourcesPage /></> };
    },
    errorElement: <><TelemetryRoute /><RouteError /></>,
  },
  {
    HydrateFallback: LoadingFeed,
    path: '/reader/:articleId/revisions/:revisionId/:filename',
    loader: loadProtectedSession,
    shouldRevalidate: revalidateSession,
    lazy: pdfRoute,
    errorElement: <><TelemetryRoute /><RouteError /></>,
  },
  {
    HydrateFallback: LoadingFeed,
    path: '/reader/:id/:filename',
    loader: loadProtectedSession,
    shouldRevalidate: revalidateSession,
    lazy: pdfRoute,
    errorElement: <><TelemetryRoute /><RouteError /></>,
  },
  {
    HydrateFallback: LoadingFeed,
    path: '/login',
    loader: loadLogin,
    lazy: async () => {
      const { LoginPage } = await import('./landing');
      return { element: <><TelemetryRoute /><LoginPage /></> };
    },
    ErrorBoundary: RouteError,
  },
  {
    HydrateFallback: LoadingFeed,
    path: '/access',
    loader: loadAccess,
    lazy: async () => {
      const { AccessPage } = await import('./pages');
      return { element: <><TelemetryRoute /><AccessPage /></> };
    },
    errorElement: <><TelemetryRoute /><AccessDeniedState /></>,
  },
  {
    HydrateFallback: LoadingFeed,
    path: '/',
    id: 'feed-root',
    loader: loadAuthenticatedSession,
    shouldRevalidate: revalidateSession,
    element: <Layout />,
    errorElement: <RouteError />,
    children: [
      { index: true, Component: NoticeListRoute },
      { path: 'articles/:id', loader: openNotice, lazy: async () => ({ Component: (await import('./article-detail')).ArticleDetailPage }) },
      { path: 'sources', lazy: async () => ({ Component: (await import('./pages')).SourcesPage }) },
      { path: 'subscriptions', lazy: async () => ({ Component: (await import('./subscriptions')).SubscriptionsPage }) },
      { path: 'account', lazy: async () => ({ Component: (await import('./pages')).AccountPage }) },
      { path: '*', element: <NotFound /> },
    ],
  },
];

async function mountFeed() {
  // The static loading state is already visible. Give the browser a chance to
  // process input between evaluating the bundle and mounting the router.
  const scheduler = (window as Window & { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  await (scheduler?.yield?.() ?? new Promise<void>(resolve => setTimeout(resolve, 0)));
  const router = createBrowserRouter(routes);
  createRoot(document.getElementById('root')!).render(
    <ThemeProvider>
      <RouterProvider router={router} />
      <Toaster />
    </ThemeProvider>,
  );
}

void mountFeed();
