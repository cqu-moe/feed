import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { Link, useLocation, useOutletContext, useSearchParams } from 'react-router';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Input,
  Label,
  PageHeader,
  PageState,
  Skeleton,
} from '@cqu-moe/ui';
import { ChevronLeft, ChevronRight, Paperclip, Search, X } from 'lucide-react';
import {
  parseArticleList,
  parseSources,
  requestJson,
  readingRequestState,
  type ReadingRequestState,
  type ArticleListItem,
  type ArticleList,
  type Source,
} from './api';
import {
  AccessDeniedState,
  LoginRequiredState,
  RetryButton,
  formatPublicationDate,
  usePageTitle,
} from './components';
import { captureFeedEvent } from './telemetry';
import { emptyFilters, NoticeFilters, FilterTags, type Filters } from './notice-filters';
import { rememberNoticePosition, restoreNoticePosition } from './notice-navigation';
import { createSourceCatalog } from './source-catalog';
import './notices.css';

type SourceState = ReadingRequestState<Source[]>;
type ArticleListState =
  | Exclude<ReadingRequestState<ArticleList>, { kind: 'success' }>
  | { kind: 'success'; data: ArticleList; search: string };

function searchParams(query: string, filters: Filters, page = 1) {
  const params = new URLSearchParams();
  if (query.trim()) params.set('q', query.trim());
  if (filters.site) params.set('site', filters.site);
  for (const id of filters.sources) params.append('source', id);
  if (filters.from) params.set('from', filters.from);
  if (filters.to) params.set('to', filters.to);
  if (page > 1) params.set('page', String(page));
  return params;
}

function noticeDate(article: ArticleListItem): { value: string | null; label: string } {
  if (article.publishedAt) {
    return { value: article.publishedAt, label: formatPublicationDate(article.publishedAt) };
  }
  if (article.capturedAt) {
    return {
      value: article.capturedAt,
      label: `采集于 ${formatPublicationDate(article.capturedAt)}`,
    };
  }
  return { value: null, label: '时间未记录' };
}

function noticeExcerpt(article: ArticleListItem) {
  const excerpt = article.excerpt.trim().replace(/^[—–-]\s*\d+\s*[—–-]\s*/, '');
  return excerpt.startsWith(article.title) ? excerpt.slice(article.title.length).trim() : excerpt;
}

function initialHome(value: unknown) {
  if (value === undefined) return null;
  try {
    const list = parseArticleList(value);
    if (list.page !== 1 || list.searchKind) return null;
    return { list, sources: parseSources(value) };
  } catch {
    // A rolling deployment can still use the independent reading endpoints.
    return null;
  }
}

export function ArticlesPage() {
  usePageTitle('重大通知存档');
  const [params, setParams] = useSearchParams();
  const location = useLocation();
  const committedQuery = params.get('q') ?? '';
  const filters: Filters = {
    site: params.get('site') ?? '',
    sources: [...new Set(params.getAll('source').filter(Boolean))],
    from: params.get('from') ?? '',
    to: params.get('to') ?? '',
  };
  const committedPage = Math.max(1, Number.parseInt(params.get('page') ?? '1', 10) || 1);
  const search = searchParams(committedQuery, filters, committedPage).toString();
  const input = useRef<HTMLInputElement>(null);
  const entry = useOutletContext();
  const [home] = useState(() => !search ? initialHome(entry) : null);
  const initialList = useRef(Boolean(home));
  const [sourceState, setSourceState] = useState<SourceState>(() => home
    ? { kind: 'success', data: home.sources } : { kind: 'loading' });
  const [listState, setListState] = useState<ArticleListState>(() => home
    ? { kind: 'success', data: home.list, search } : { kind: 'loading' });
  const [sourceReloadKey, setSourceReloadKey] = useState(0);
  const [listReloadKey, setListReloadKey] = useState(0);
  const searchOperation = useRef<{
    search: string;
    id: string;
    attemptId: string;
    startedAt: number;
    hasQuery: boolean;
    hasSourceFilter: boolean;
    page: number;
  } | null>(null);

  useLayoutEffect(() => {
    if (input.current) input.current.value = committedQuery;
  }, [committedQuery]);

  useLayoutEffect(() => {
    if (listState.kind !== 'success') return;
    restoreNoticePosition(location.key, listState.search, location.state?.restoreKey);
  }, [listState]);

  useEffect(() => {
    if (home && !sourceReloadKey) return;
    const controller = new AbortController();
    if (sourceReloadKey) setSourceState({ kind: 'loading' });
    requestJson('/api/sources', parseSources, {
      signal: controller.signal, headers: { 'X-Feed-View': 'catalog' },
    }).then((result) => {
      if (!controller.signal.aborted) setSourceState(readingRequestState(result));
    });
    return () => controller.abort();
  }, [home, sourceReloadKey]);

  useEffect(() => {
    if (initialList.current) {
      initialList.current = false;
      return;
    }
    const controller = new AbortController();
    if (searchOperation.current?.search !== search) searchOperation.current = null;
    setListState(current => current.kind === 'success' || current.kind === 'loading' ? current : { kind: 'loading' });
    const suffix = search ? '?' + search : '';
    requestJson(`/api/articles${suffix}`, parseArticleList, { signal: controller.signal }).then((result) => {
      if (!controller.signal.aborted) {
        const nextState = readingRequestState(result);
        setListState(nextState.kind === 'success' ? { ...nextState, search } : nextState);
        const operation = searchOperation.current;
        if (operation?.search === search) {
          if (result.ok) {
            captureFeedEvent('feed_search_completed', {
              operation: 'search_filter',
              flow: 'reading',
              stage: 'result',
              outcome: 'success',
              operation_id: operation.id,
              attempt_id: operation.attemptId,
              result_count: result.data.total,
              zero_results: result.data.total === 0,
              has_query: operation.hasQuery,
              has_source_filter: operation.hasSourceFilter,
              page: result.data.page,
              duration_ms: Math.max(0, Math.round(performance.now() - operation.startedAt)),
              duration_basis: 'user_action_to_search_result',
            });
            searchOperation.current = null;
          } else {
            captureFeedEvent('feed_search_completed', {
              operation: 'search_filter',
              flow: 'reading',
              stage: 'result',
              outcome: 'failure',
              operation_id: operation.id,
              attempt_id: operation.attemptId,
              error_code: result.status === 0 ? 'network_failed' : `http_${result.status}`,
              has_query: operation.hasQuery,
              has_source_filter: operation.hasSourceFilter,
              page: operation.page,
              duration_ms: Math.max(0, Math.round(performance.now() - operation.startedAt)),
              duration_basis: 'user_action_to_search_result',
            });
          }
        }
      }
    });
    return () => controller.abort();
  }, [search, listReloadKey]);

  const catalog = useMemo(() => createSourceCatalog(
    sourceState.kind === 'success' ? sourceState.data : [],
  ), [sourceState]);
  function commit(query: string, next: Filters, page = 1) {
    const params = searchParams(query, next, page);
    if (search === params.toString()) return;
    searchOperation.current = {
      search: params.toString(), id: crypto.randomUUID(), attemptId: crypto.randomUUID(), startedAt: performance.now(),
      hasQuery: Boolean(query.trim()), hasSourceFilter: Boolean(next.site || next.sources.length), page,
    };
    // Disable stale links in the same commit as the URL change. A quick
    // Back must also see the submitted query before restoring the old one.
    setParams(params, { flushSync: true });
  }

  function retrySearch() {
    searchOperation.current = searchOperation.current
      ? { ...searchOperation.current, attemptId: crypto.randomUUID() }
      : null;
    setListReloadKey((key) => key + 1);
  }

  function clearFilters() {
    if (input.current) input.current.value = '';
    commit('', emptyFilters);
  }

  if (
    sourceState.kind === 'forbidden' ||
    sourceState.kind === 'unauthorized' ||
    listState.kind === 'forbidden' ||
    listState.kind === 'unauthorized'
  ) {
    if (sourceState.kind === 'unauthorized' || listState.kind === 'unauthorized') {
      return <LoginRequiredState />;
    }
    return <AccessDeniedState />;
  }

  const hasFilters = Boolean(committedQuery || filters.site || filters.sources.length || filters.from || filters.to);
  const resultList = listState.kind === 'success' ? listState : null;
  const relatedResults = resultList?.data.searchKind === 'related';
  const results = resultList?.data ?? null;
  const resultSearch = resultList?.search ?? '';
  const hasResultQuery = new URLSearchParams(resultSearch).has('q');
  const updating = resultList !== null && resultList.search !== search;

  const resultLink = {
    state: { listSearch: resultSearch, restoreKey: location.key },
    'aria-disabled': updating || undefined,
    tabIndex: updating ? -1 : undefined,
    onClick(event: MouseEvent<HTMLAnchorElement>) {
      if (updating) {
        event.preventDefault();
        return;
      }
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
      rememberNoticePosition(location.key, resultSearch, event.currentTarget);
    },
  };

  return (
    <>
      <div className="notice-heading">
        <PageHeader title="重大通知存档" />
        <span role="status">{updating && results ? '正在更新…' : results &&
          (relatedResults ? `相关通知 ${results.total} 条` : `共 ${results.total} 条通知`)}</span>
      </div>
      <search className="notice-controls">
        <form className="notice-tools" action="/" method="get" onSubmit={event => {
          event.preventDefault();
          const query = input.current?.value ?? '';
          if (input.current) input.current.value = query.trim();
          commit(query, filters);
        }}>
          <div className="notice-search">
            <Label className="sr-only" htmlFor="notice-query">搜索通知</Label>
            <Search aria-hidden="true" />
            <Input ref={input} id="notice-query" name="q" type="search" enterKeyHint="search"
              placeholder="搜索标题、正文或附件" autoComplete="off" autoCorrect="off"
              spellCheck={false} defaultValue={committedQuery} />
          </div>
          <Button type="submit">搜索</Button>
        </form>
        <NoticeFilters filters={filters} catalog={catalog} loading={sourceState.kind === 'loading'}
          onApply={next => commit(input.current?.value ?? committedQuery, next)} />
      </search>
      {hasFilters && <div className="notice-result-meta">
        <FilterTags filters={filters} catalog={catalog} onApply={next => commit(committedQuery, next)} />
        <Button type="button" size="sm" variant="ghost" onClick={clearFilters}>
          <X aria-hidden="true" />清除筛选
        </Button>
      </div>}

      {sourceState.kind === 'error' && (
        <Alert variant="destructive" className="notice-source-alert">
          <AlertTitle>来源筛选加载失败</AlertTitle>
          <AlertDescription>
            通知列表仍可查看。{sourceState.message}
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setSourceReloadKey((key) => key + 1)}
            >
              重试来源
            </Button>
          </AlertDescription>
        </Alert>
      )}

      {listState.kind === 'loading' && (
        <div role="status" className="notice-loading" aria-busy="true">
          <span className="sr-only">正在加载通知</span>
          {Array.from({ length: 6 }, (_, index) =>
            <div key={index}><Skeleton /><Skeleton /></div>)}
        </div>
      )}
      {listState.kind === 'error' && (
        <PageState
          state="error"
          title="暂时无法加载通知"
          description={`${listState.message}筛选条件已保留，你可以重试。`}
          action={<><RetryButton onClick={retrySearch} />{committedQuery &&
            <Button variant="outline" onClick={() => {
              if (input.current) input.current.value = '';
              commit('', filters);
            }}>按当前条件浏览</Button>}</>}
        />
      )}
      {listState.kind === 'not-found' && (
        <PageState
          state="not-found"
          title="通知索引不可用"
          description="索引尚未就绪或链接已失效，请稍后重试。"
          action={<RetryButton onClick={retrySearch} />}
        />
      )}
      {!updating && results?.articles.length === 0 && (
        <PageState
          state="empty"
          title={hasFilters ? '没有找到匹配通知' : '还没有采集到通知'}
          description={
            hasFilters
              ? '试试其他关键词，或调整筛选条件。'
              : '每日采集运行后，新通知会出现在这里。'
          }
          action={committedPage > 1 ? <Button variant="outline" onClick={() => commit(committedQuery, filters)}>返回第一页</Button> : undefined}
        />
      )}
      {results && results.articles.length > 0 && (
        <>
          <div className="notice-list" data-feed-sensitive aria-busy={updating}>
            {results.articles.map(article => {
              const date = noticeDate(article);
              const excerpt = noticeExcerpt(article);
              const origin = catalog.getOrigin(article.sourceId, article.sourceName);
              return (
                <article className="notice-row" key={article.id}>
                  <div className="notice-main">
                    <h2>
                      <Link id={'notice-' + article.id} className="notice-title" to={`/articles/${article.id}`} {...resultLink}>
                        {article.title}
                      </Link>
                    </h2>
                    {article.match && (
                      <p className="notice-match">
                        {article.match.href ? <Link id={'notice-match-' + article.id} to={article.match.href} {...resultLink}>
                          {article.match.label}
                        </Link> : article.match.label}
                      </p>
                    )}
                    {excerpt && <p className={hasResultQuery ? 'notice-excerpt notice-hit' : 'notice-excerpt'}>{excerpt}</p>}
                  </div>
                  <div className="notice-origin">
                    <span>{origin.site}</span>
                    {origin.column && <span>{origin.column}</span>}
                  </div>
                  <div className="notice-end">
                    {date.value ? <time dateTime={date.value}>{date.label}</time> : <span>{date.label}</span>}
                    {article.status === 'linked' ? <span>公众号原文</span> : article.attachmentCount > 0 && (
                      <span aria-label={`${article.attachmentCount} 个附件`}>
                        <Paperclip aria-hidden="true" />{article.attachmentCount}
                      </span>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
          {!relatedResults && results.total > results.pageSize && (
            <nav className="notice-pagination" aria-label="通知分页">
              <span>{updating ? '正在更新…' : `第 ${results.page} / ${Math.ceil(results.total / results.pageSize)} 页`}</span>
              <div>
                <Button type="button" variant="outline" size="icon" aria-label="上一页"
                  disabled={updating || results.page <= 1} onClick={() => commit(committedQuery, filters, results.page - 1)}>
                  <ChevronLeft aria-hidden="true" />
                </Button>
                <Button type="button" variant="outline" size="icon" aria-label="下一页"
                  disabled={updating || results.page >= Math.ceil(results.total / results.pageSize)}
                  onClick={() => commit(committedQuery, filters, results.page + 1)}>
                  <ChevronRight aria-hidden="true" />
                </Button>
              </div>
            </nav>
          )}
        </>
      )}
    </>
  );
}
