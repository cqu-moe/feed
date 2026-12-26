import { useEffect, useState } from 'react';
import { Link, useSearchParams, useRouteLoaderData } from 'react-router';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  PageHeader,
  PageState,
} from '@cqu-moe/ui';
import {
  parseSources,
  requestJson,
  readingRequestState,
  type ReadingRequestState,
  type Session,
  type SessionAccount,
  type AvailableSessionAccount,
  type Source,
} from './api';
import {
  AccessDeniedState,
  LoginRequiredState,
  RetryButton,
  StandaloneHeader,
  safeNext,
  usePageTitle,
} from './components';
import { FeedLanding } from './landing';
import { SourceDirectory } from './source-directory';

type SourceState = ReadingRequestState<Source[]>;

export function LoginPage() {
  usePageTitle('登录');
  const [params] = useSearchParams();
  const next = safeNext(params.get('next'));

  return <FeedLanding loginHref={`/auth/login?next=${encodeURIComponent(next)}`} />;
}

export function AccessPage() {
  usePageTitle('开通 Feed 访问权限');
  return (
    <div className="feed-standalone-page">
      <StandaloneHeader />
      <AccessDeniedState title="开通 Feed 访问权限" />
    </div>
  );
}

function subscriptionLimitLabel(account: AvailableSessionAccount) {
  const limit = account.subscriptionLimit;
  if (limit.kind === 'unlimited') return '无限';
  if (limit.kind === 'missing') return '暂未开通订阅额度';
  return `${limit.value} 个`;
}

function accountStateLabel(account: SessionAccount) {
  if (account.status !== 'available') {
    if (account.status === 'auth_unavailable') return '统一账号服务暂不可用';
    if (account.reason === 'AUTH_DATA_INVALID') return '暂时无法核对权限';
    if (account.reason === 'SUBJECT_UNAVAILABLE') return '用户当前不可用';
    if (account.reason === 'INVALID_CLIENT' || account.reason === 'CLIENT_NOT_ALLOWED') return '暂时无法验证账号';
    return '账户状态暂不可用';
  }
  return account.access ? '可以访问通知' : '尚未开通访问权限';
}

function accountEmailLabel(account: AvailableSessionAccount) {
  if (account.email.status === 'verified') return account.email.address;
  if (account.email.status === 'unverified') return '未验证（暂不投递邮件）';
  return '无访问权益（不显示邮箱）';
}

export function AccountPage() {
  usePageTitle('账户与订阅');
  const { session } = useRouteLoaderData('feed-root') as { session: Session };
  const account = session.account;
  const availableAccount = account?.status === 'available' ? account : undefined;
  const stateClass = availableAccount
    ? availableAccount.access
      ? 'is-ok'
      : 'is-error'
    : 'is-warning';

  return (
    <>
      <PageHeader
        title="账户与订阅"
        description="查看访问权限、订阅额度和用于接收通知的邮箱。"
      />
      <article className="feed-card feed-account-card feed-account-overview" data-feed-sensitive>
        <div className="feed-source-heading">
          <div>
            <h2>{session.user?.name ?? session.user?.email ?? '当前账号'}</h2>
            {availableAccount?.access && <Link className="feed-plain-link" to="/subscriptions">管理我的订阅</Link>}
          </div>
          <span
            className={`feed-source-state ${stateClass}`}
          >
            {account ? accountStateLabel(account) : '账户状态暂不可用'}
          </span>
        </div>
        {availableAccount ? (
          <dl className="feed-source-meta feed-account-meta">
            <div>
              <dt>通知存档访问</dt>
              <dd>{availableAccount.access ? '已开通' : '未开通'}</dd>
            </div>
            <div>
              <dt>订阅额度</dt>
              <dd>{subscriptionLimitLabel(availableAccount)}</dd>
            </div>
            <div>
              <dt>邮件投递</dt>
              <dd>{accountEmailLabel(availableAccount)}</dd>
            </div>
          </dl>
        ) : (
          <Alert variant={account?.status === 'auth_unavailable' ? 'default' : 'destructive'}>
            <AlertTitle>{account?.status === 'auth_unavailable' ? '统一账号服务暂不可用' : '暂时无法确认账户状态'}</AlertTitle>
            <AlertDescription>
              暂时无法核对访问权限和订阅额度，请稍后刷新。已保存的订阅不受影响。
            </AlertDescription>
          </Alert>
        )}
      </article>
    </>
  );
}

export function SourcesPage() {
  usePageTitle('采集状态');
  const { session } = useRouteLoaderData('feed-root') as { session: Session };
  const [state, setState] = useState<SourceState>({ kind: 'loading' });
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setState({ kind: 'loading' });
    requestJson('/api/sources', parseSources, { signal: controller.signal }).then((result) => {
      if (!controller.signal.aborted) setState(readingRequestState(result));
    });
    return () => controller.abort();
  }, [reloadKey]);

  if (state.kind === 'forbidden') {
    return <AccessDeniedState />;
  }
  if (state.kind === 'unauthorized') {
    return <LoginRequiredState />;
  }

  return (
    <div className="feed-sources-page">
      <PageHeader title="采集状态" description="展开站点可查看栏目更新情况，或直接浏览已存档的通知。" />
      {state.kind === 'loading' && (
        <PageState state="loading" title="正在加载采集状态" description="正在读取各栏目最近运行结果。" />
      )}
      {state.kind === 'error' && (
        <PageState
          state="error"
          title="暂时无法加载采集状态"
          description={`${state.message}请稍后重试。`}
          action={<RetryButton onClick={() => setReloadKey((key) => key + 1)} />}
        />
      )}
      {state.kind === 'not-found' && (
        <PageState
          state="not-found"
          title="采集状态不可用"
          description="请稍后重试。"
          action={<RetryButton onClick={() => setReloadKey((key) => key + 1)} />}
        />
      )}
      {state.kind === 'success' && state.data.length === 0 && (
        <PageState state="empty" title="还没有配置栏目" description="首批栏目接入后会显示采集状态。" />
      )}
      {state.kind === 'success' && state.data.length > 0 && (
        <SourceDirectory sources={state.data} admin={session.admin} />
      )}
    </div>
  );
}
