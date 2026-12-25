import { lazy, Suspense, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  createBrowserRouter,
  isRouteErrorResponse,
  Link,
  NavLink,
  Outlet,
  redirect,
  RouterProvider,
  useLocation,
  useLoaderData,
  useNavigate,
  useRouteError,
  useRouteLoaderData,
  type LoaderFunctionArgs,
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
import { parseSession, requestJson, type Session } from './api';
import { AccessDeniedState, AdminDeniedState, FeedBrand, LoginRequiredState, LogoutButton, safeNext, usePageTitle } from './components';
import { AccessPage, AccountPage, LoginPage, SourcesPage } from './pages';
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

const PdfReader = lazy(() => import('./pdf-reader'));

type RootLoader = { session: Session };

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

function loginRedirect() {
  const current = window.location.pathname + window.location.search;
  return `/login?next=${encodeURIComponent(current)}`;
}

async function loadAuthenticatedSession(): Promise<RootLoader> {
  const startedAt = performance.now();
  const result = await requestJson('/api/session', parseSession);
  if (!result.ok) throw new Response(null, { status: result.status });
  if (!result.data.authenticated) throw redirect(loginRedirect());
  confirmSession(result.data, startedAt);
  return { session: result.data };
}

async function loadProtectedSession(): Promise<RootLoader> {
  const startedAt = performance.now();
  const result = await requestJson('/api/session', parseSession);
  if (!result.ok) throw new Response(null, { status: result.status });
  if (!result.data.authenticated) throw redirect(loginRedirect());
  confirmSession(result.data, startedAt);
  if (!result.data.entitled) {
    const current = window.location.pathname + window.location.search;
    throw redirect(`/access?returnTo=${encodeURIComponent(current)}`);
  }
  return { session: result.data };
}

async function loadAdminSession(): Promise<RootLoader> {
  const startedAt = performance.now();
  const result = await requestJson('/api/session', parseSession);
  if (!result.ok) throw new Response(null, { status: result.status });
  if (!result.data.authenticated) throw redirect(loginRedirect());
  confirmSession(result.data, startedAt);
  if (!result.data.admin) throw new Response(null, { status: 403 });
  return { session: result.data };
}

async function loadLogin({ request }: LoaderFunctionArgs) {
  const startedAt = performance.now();
  const result = await requestJson('/api/session', parseSession);
  if (!result.ok) return null;
  if (!result.data.authenticated) return null;
  confirmSession(result.data, startedAt);
  const next = safeNext(new URL(request.url).searchParams.get('next'));
  if (!result.data.entitled && !(result.data.admin && next.startsWith('/admin/'))) throw redirect('/account');
  throw redirect(next);
}

async function loadAccess() {
  const startedAt = performance.now();
  const result = await requestJson('/api/session', parseSession);
  if (!result.ok) throw new Response(null, { status: result.status });
  if (!result.data.authenticated) throw redirect(loginRedirect());
  confirmSession(result.data, startedAt);
  if (result.data.entitled) {
    throw redirect(safeNext(new URL(window.location.href).searchParams.get('returnTo')));
  }
  return { session: result.data };
}

// Search, revision and page changes fetch their own authorized resources.
// Recheck the session on entry, explicit revalidation and mutations as usual.
const revalidateSession: ShouldRevalidateFunction = ({
  currentUrl, nextUrl, formMethod, defaultShouldRevalidate,
}) => {
  const path = currentUrl.pathname;
  if (!formMethod && path === nextUrl.pathname && currentUrl.search !== nextUrl.search
    && (path === '/' || path.startsWith('/articles/') || path.startsWith('/reader/'))) return false;
  return defaultShouldRevalidate;
};

function Layout() {
  const listPosition = useRef<{ search: string; id: string; top: number } | null>(null);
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
        <Outlet context={listPosition} />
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

function LoadingFeed() {
  return <p className="feed-initial-loading" role="status">正在加载…</p>;
}

const router = createBrowserRouter([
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
    element: <><TelemetryRoute /><Suspense fallback={<p role="status">正在加载 PDF 阅读器…</p>}><PdfReader /></Suspense></>,
    errorElement: <><TelemetryRoute /><RouteError /></>,
  },
  {
    HydrateFallback: LoadingFeed,
    path: '/reader/:id/:filename',
    loader: loadProtectedSession,
    shouldRevalidate: revalidateSession,
    element: <><TelemetryRoute /><Suspense fallback={<p role="status">正在加载 PDF 阅读器…</p>}><PdfReader /></Suspense></>,
    errorElement: <><TelemetryRoute /><RouteError /></>,
  },
  {
    HydrateFallback: LoadingFeed,
    path: '/login',
    loader: loadLogin,
    element: <><TelemetryRoute /><LoginPage /></>,
    errorElement: <><TelemetryRoute /><LoginPage /></>,
  },
  {
    HydrateFallback: LoadingFeed,
    path: '/access',
    loader: loadAccess,
    element: <><TelemetryRoute /><AccessPage /></>,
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
      { index: true, lazy: async () => ({ Component: (await import('./notices')).ArticlesPage }) },
      { path: 'articles/:id', lazy: async () => ({ Component: (await import('./article-detail')).ArticleDetailPage }) },
      { path: 'sources', element: <SourcesPage /> },
      { path: 'subscriptions', lazy: async () => ({ Component: (await import('./subscriptions')).SubscriptionsPage }) },
      { path: 'account', element: <AccountPage /> },
      { path: '*', element: <NotFound /> },
    ],
  },
]);

createRoot(document.getElementById('root')!).render(
  <ThemeProvider>
    <RouterProvider router={router} />
    <Toaster />
  </ThemeProvider>,
);
