import { Fragment, lazy, memo, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useLoaderData, useLocation, useParams, useSearchParams } from 'react-router';
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  PageHeader,
  PageState,
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@cqu-moe/ui';
import { Archive, ArrowLeft, Download, ExternalLink, FileText, History, Paperclip } from 'lucide-react';
import {
  parseArticleDetail,
  parseArticleRevisions,
  requestJson,
  readingRequestState,
  type ReadingRequestState,
  type ApiResult,
  type ArticleDetailResponse,
  type ArticleRevisionsResponse,
  type Attachment,
  type RevisionRequirement,
} from './api';
import {
  AccessDeniedState,
  LoginRequiredState,
  RetryButton,
  formatBytes,
  formatDateTime,
  formatPublicationDate,
  isPdf,
  usePageTitle,
} from './components';
import { captureFeedEvent } from './telemetry';
import { readingParagraphs, TableProse } from './reading-tables';

const OcrReading = lazy(async () => ({ default: (await import('./ocr-reading')).OcrReading }));

type DetailState =
  | Exclude<ReadingRequestState<ArticleDetailResponse>, { kind: 'success' }>
  | {
      kind: 'success';
      data: ArticleDetailResponse;
      historical?: boolean;
      transitioningTo?: string | null;
    };
type RevisionListState = ReadingRequestState<ArticleRevisionsResponse>;
type DetailPanel = null | 'history' | 'archive';
type ReadingMode = 'text' | 'original';
type ReadablePdfAttachment = Attachment & { url: string };

const revisionStates = new Map([
  ['ready', '完整版本'],
  ['assembling', '正在核对'],
  ['blocked', '缺项或失败'],
]);

const changeKinds = new Map([
  ['baseline', '首次存档'],
  ['substantive', '实质变化'],
  ['presentation_only', '排版变化'],
  ['unclassified', '待分类'],
]);

const requirementKinds = new Map([
  ['body', '统一正文'],
  ['snapshot', '原貌存档'],
  ['attachment', '附件'],
  ['body_pdf', '正文 PDF'],
  ['body_ocr', '正文识别'],
  ['screenshot', '截图'],
]);

const requirementStates = new Map([
  ['fulfilled', '已验证'],
  ['pending', '等待'],
  ['failed', '失败'],
]);

const requirementErrors = new Map([
  ['ocr_pending', '正文扫描页仍在识别中'],
  ['artifact_missing', '源站产物未保存成功'],
  ['attachment_missing', '附件未保存成功'],
]);

function revisionStateLabel(state: string): string {
  return revisionStates.get(state) ?? state;
}

function changeKindLabel(changeKind: string): string {
  return changeKinds.get(changeKind) ?? changeKind;
}

function requirementKindLabel(kind: string): string {
  return requirementKinds.get(kind) ?? kind;
}

function requirementStateLabel(state: string): string {
  return requirementStates.get(state) ?? state;
}

function requirementErrorLabel(error: string | null | undefined): string | null {
  if (!error) return null;
  return requirementErrors.get(error) ?? error;
}

function requirementTitle(requirement: RevisionRequirement): string {
  return requirement.name ?? requirement.filename ?? requirementKindLabel(requirement.kind);
}

function attachmentFilename(attachment: Attachment): string | null {
  const fromUrl = attachment.url?.match(/\/(?:files|reader)\/[^/]+\/(?:revisions\/[^/]+\/)?([^/?#]+\.pdf)$/i);
  return attachment.filename ?? fromUrl?.[1] ?? null;
}

function pdfReaderUrl(articleId: string, attachment: Attachment, revisionId?: string): string | null {
  if (!attachment.url) return null;
  const filename = attachmentFilename(attachment);
  if (revisionId && filename) {
    return `/reader/${encodeURIComponent(articleId)}/revisions/${encodeURIComponent(revisionId)}/${filename}`;
  }
  return attachment.url.replace('/api/files/', '/reader/');
}

function attachmentFormat(attachment: Attachment): string {
  const extension = attachment.name.match(/\.([a-z0-9]+)$/i)?.[1];
  return extension?.toUpperCase() ?? attachment.contentType ?? '未知格式';
}

function isReadablePdf(attachment: Attachment): attachment is ReadablePdfAttachment {
  const saved = new Set(['complete', 'downloaded', 'success']);
  return saved.has(attachment.status.toLowerCase()) && Boolean(attachment.url) && isPdf(attachment);
}

function readingDocumentKey(data: ArticleDetailResponse): string {
  return JSON.stringify([
    data.article.id,
    data.revision?.id ?? null,
    data.article.capturedAt,
    data.attachments.map(attachment => [
      attachment.id,
      attachment.filename,
      attachment.url,
      attachment.role,
    ]),
  ]);
}

function textUnavailableReason(article: ArticleDetailResponse['article'], paragraphs: string[], hasPdf: boolean): string | null {
  if (article.ocr?.pages.length || article.readingTables.length) return null;
  if (paragraphs.length > 0) return null;
  if (!hasPdf) return '这个版本没有可读正文，请查看原网页。';
  if (article.ocr?.status === 'pending') return '正在识别文字，可先阅读 PDF 原件。';
  if (article.ocr?.status === 'failed') return '文字识别未完成，可阅读 PDF 原件。';
  return '暂未提取到可读文字，可阅读 PDF 原件。';
}

function readingDocument(
  data: ArticleDetailResponse,
  selectedBodyPdfId?: string,
): {
  bodyPdfs: Attachment[];
  ordinaryAttachments: Attachment[];
  selectedBodyPdf?: ReadablePdfAttachment;
  paragraphs: string[];
  textUnavailable: string | null;
} {
  const bodyPdfs = data.attachments.filter(attachment => attachment.role === 'body-pdf');
  const ordinaryAttachments = data.attachments.filter(attachment => attachment.role !== 'body-pdf');
  const accessibleBodyPdfs = bodyPdfs.filter(isReadablePdf);
  const selectedBodyPdf = accessibleBodyPdfs.find(attachment => attachment.id === selectedBodyPdfId)
    ?? accessibleBodyPdfs[0];
  const paragraphs = data.article.ocr?.pages.length || data.article.readingTables.length
    ? [] : readingParagraphs(data.article.bodyText);
  return {
    bodyPdfs,
    ordinaryAttachments,
    selectedBodyPdf,
    paragraphs,
    textUnavailable: textUnavailableReason(data.article, paragraphs, Boolean(selectedBodyPdf)),
  };
}

export function ArticleDetailPage() {
  const { id = '' } = useParams();
  const entry = useRef(useLoaderData() as {
    id: string; controller: AbortController; startedAt: number; result: Promise<ApiResult<ArticleDetailResponse>>;
  } | null);
  const [params, setParams] = useSearchParams();
  const selectedRevisionId = params.get('revision') ?? '';
  const location = useLocation();
  const listSearch = typeof location.state?.listSearch === 'string' ? location.state.listSearch : '';
  const restoreKey = typeof location.state?.restoreKey === 'string' ? location.state.restoreKey : '';
  const listUrl = listSearch ? '/?' + listSearch : '/';
  useLayoutEffect(() => { window.scrollTo(0, 0); }, [id]);
  const [state, setState] = useState<DetailState>({ kind: 'loading' });
  usePageTitle(state.kind === 'success' ? state.data.article.title : {
    loading: '正在加载通知',
    error: '暂时无法加载通知',
    forbidden: '这篇通知暂时无法访问',
    unauthorized: '登录已过期',
    'not-found': '未找到这篇通知',
  }[state.kind]);
  const [separateHistory, setSeparateHistory] = useState<RevisionListState>({ kind: 'loading' });
  const [openPanel, setOpenPanel] = useState<DetailPanel>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [historyReloadKey, setHistoryReloadKey] = useState(0);
  const [readingMode, setReadingMode] = useState<ReadingMode>('text');
  const [selectedBodyPdfId, setSelectedBodyPdfId] = useState<string>();
  const data = state.kind === 'success' ? state.data : null;
  const revisionState: RevisionListState = data?.history ? { kind: 'success', data: data.history } : separateHistory;
  const needsHistory = data?.article.id === id && data.article.status !== 'linked' && !data.history;
  const currentDocument = useMemo(() => data && readingDocument(data, selectedBodyPdfId),
    [data, selectedBodyPdfId]);
  const modeDocumentKey = useRef<string | null>(null);
  const openOperation = useRef<{
    key: string;
    id: string;
    attemptId: string;
    startedAt: number;
  } | null>(null);

  useEffect(() => {
    const pending = !selectedRevisionId && entry.current?.id === id ? entry.current : null;
    entry.current = null;
    const controller = pending?.controller ?? new AbortController();
    setState((current) => current.kind === 'success' && current.data.article.id === id
      ? { ...current, historical: current.historical, transitioningTo: selectedRevisionId }
      : { kind: 'loading' });
    const operationKey = `${id}\0${selectedRevisionId}`;
    const previous = openOperation.current;
    openOperation.current = previous?.key === operationKey
      ? { ...previous, attemptId: crypto.randomUUID(), startedAt: performance.now() }
      : { key: operationKey, id: crypto.randomUUID(), attemptId: crypto.randomUUID(), startedAt: pending?.startedAt ?? performance.now() };
    const detailPath = selectedRevisionId
      ? `/api/articles/${encodeURIComponent(id)}/revisions/${encodeURIComponent(selectedRevisionId)}`
      : `/api/articles/${encodeURIComponent(id)}`;
    const detail = pending?.result ?? requestJson(detailPath, parseArticleDetail, {
      signal: controller.signal, headers: { 'X-Feed-View': 'detail' },
    });
    detail.then((result) => {
      if (!controller.signal.aborted) {
        if (result.ok) {
          const key = readingDocumentKey(result.data);
          if (modeDocumentKey.current !== key) {
            modeDocumentKey.current = key;
            setSelectedBodyPdfId(undefined);
            const hasOriginal = result.data.attachments.some(file => file.role === 'body-pdf' && isReadablePdf(file));
            setReadingMode(hasOriginal ? 'original' : 'text');
          }
        }
        const nextState = readingRequestState(result);
        setState(nextState.kind === 'success'
          ? { ...nextState, historical: Boolean(selectedRevisionId), transitioningTo: undefined }
          : nextState);
        const operation = openOperation.current;
        if (result.ok && operation && (!result.data.revision || result.data.revision.readable)) {
          captureFeedEvent('feed_item_opened', {
            operation: 'article_read',
            flow: 'reading',
            stage: 'opened',
            outcome: 'success',
            operation_id: operation.id,
            attempt_id: operation.attemptId,
            article_id: result.data.article.id,
            revision_id: result.data.revision?.id ?? null,
            content_kind: 'article',
            ocr_used: Boolean(result.data.article.ocr?.pages.length),
            revision_state: result.data.revision?.state ?? 'ready',
            duration_ms: Math.max(0, Math.round(performance.now() - operation.startedAt)),
            duration_basis: 'content_request_to_readable_response',
          });
          openOperation.current = null;
        }
      }
    });
    return () => controller.abort();
  }, [id, selectedRevisionId, reloadKey]);

  useEffect(() => {
    if (!needsHistory) return;
    const controller = new AbortController();
    setSeparateHistory({ kind: 'loading' });
    requestJson(`/api/articles/${encodeURIComponent(id)}/revisions`, parseArticleRevisions, {
      signal: controller.signal,
    }).then((result) => {
      if (!controller.signal.aborted) setSeparateHistory(readingRequestState(result));
    });
    return () => controller.abort();
  }, [needsHistory, id, historyReloadKey]);

  if (state.kind === 'forbidden') return <AccessDeniedState title="这篇通知暂时无法访问" />;
  if (state.kind === 'unauthorized') return <LoginRequiredState />;
  if (state.kind === 'loading' || (state.kind === 'success' && state.data.article.id !== id)) {
    return <PageState state="loading" title="正在加载通知" description="正在读取正文和附件。" />;
  }
  if (state.kind === 'error') {
    return (
      <PageState
        state="error"
        title="暂时无法加载通知"
        description={`${state.message}请重试，已采集内容仍会保留。`}
        action={<RetryButton onClick={() => setReloadKey((key) => key + 1)} />}
      />
    );
  }
  if (state.kind === 'not-found') {
    return (
      <PageState
        state="not-found"
        title="未找到这篇通知"
        description="它可能尚未采集，或存档链接已发生变化。"
        action={
          <Button asChild variant="outline">
            <Link to={listUrl} state={{ restoreKey }}>
              <ArrowLeft aria-hidden="true" />
              返回通知列表
            </Link>
          </Button>
        }
      />
    );
  }

  const { article, revision, requirements } = state.data;
  const revisions = revisionState.kind === 'success' ? revisionState.data.revisions : [];
  const currentRevisionId = revisions.filter((item) => item.state === 'ready')
    .sort((a, b) => b.revisionNo - a.revisionNo)[0]?.id
    ?? (!selectedRevisionId && revision?.state === 'ready' ? revision.id : undefined);
  const selectedRevision = state.historical
    ? revision ?? revisions.find((item) => item.id === selectedRevisionId)
    : undefined;
  const activeRevisionId = revision?.id ?? selectedRevision?.id ?? currentRevisionId;
  const canReadRevision = !revision || revision.readable;
  const historicalCompleteRevision = state.historical && revision
    ? revisions.filter((item) => item.id !== revision.id && item.state === 'ready')
      .sort((a, b) => b.revisionNo - a.revisionNo)[0]
    : undefined;
  const completeRevisionDirection = historicalCompleteRevision && revision
    && Date.parse(historicalCompleteRevision.observedAt) >= Date.parse(revision.observedAt)
    ? '更新'
    : '历史';
  const partialSnapshot = revision && !canReadRevision
    && requirements?.some(item => item.kind === 'snapshot' && item.state === 'fulfilled')
    && article.snapshotUrl === `/api/articles/${article.id}/revisions/${revision.id}/snapshot`
    ? article.snapshotUrl : null;
  const newestRevision = [...revisions].sort(
    (a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt),
  )[0];
  const latestRevisionUnready = !state.historical
    && Boolean(currentRevisionId)
    && Boolean(newestRevision)
    && newestRevision?.state !== 'ready'
    && newestRevision?.id !== currentRevisionId;
  if (!currentDocument) return null;
  const { ordinaryAttachments, selectedBodyPdf } = currentDocument;

  function selectRevision(revisionId: string | null) {
    const next = new URLSearchParams(params);
    if (revisionId) next.set('revision', revisionId);
    else next.delete('revision');
    setParams(next, { state: location.state });
  }

  const linked = article.status === 'linked';
  const hasOriginals = canReadRevision && currentDocument.bodyPdfs.length > 0;
  const originalOnly = hasOriginals && Boolean(selectedBodyPdf) && currentDocument.textUnavailable !== null;
  const showModes = hasOriginals && (!originalOnly || currentDocument.bodyPdfs.length > 1);
  const snapshot = canReadRevision && article.snapshotUrl && (
    <a className="feed-text-action" href={article.snapshotUrl}>
      网页快照<ExternalLink aria-hidden="true" />
    </a>
  );
  const header = (
    <>
      <nav className="feed-reading-toolbar" aria-label="通知操作">
        <Link className="feed-back-link" to={listUrl} state={{ restoreKey }}>
          <ArrowLeft aria-hidden="true" />返回通知列表
        </Link>
        {!linked && <div className="feed-reading-actions">
          <Button type="button" variant="ghost" size="sm" data-detail-panel="history" aria-label="历史版本"
            onClick={() => setOpenPanel('history')}>
            <History aria-hidden="true" /><span>历史版本</span>
          </Button>
          <Button type="button" variant="ghost" size="sm" data-detail-panel="archive" aria-label="存档信息"
            onClick={() => setOpenPanel('archive')}>
            <Archive aria-hidden="true" /><span>存档信息</span>
          </Button>
        </div>}
      </nav>
      <div className="feed-reading-header">
        <PageHeader title={article.title} />
        <div className="feed-reading-meta">
          <span>{article.sourceName}{article.publishedAt && <>
            {' · '}<time dateTime={article.publishedAt}>发布 {formatPublicationDate(article.publishedAt)}</time>
          </>}</span>
          <div>
            <a className="feed-reading-source" href={article.url} target="_blank" rel="noreferrer">
              {linked ? '阅读微信公众号原文' : '查看原网页'}<ExternalLink aria-hidden="true" />
            </a>
            {!linked && !showModes && snapshot}
            {!linked && canReadRevision && selectedBodyPdf && (
              <a className="feed-text-action" target="_blank" rel="noreferrer"
                href={pdfReaderUrl(article.id, selectedBodyPdf, revision?.id) ?? selectedBodyPdf.url}>
                单独打开 PDF<ExternalLink aria-hidden="true" />
              </a>
            )}
            {!linked && canReadRevision && ordinaryAttachments.length > 0 && (
              <a className="feed-text-action" href="#notice-attachments">
                <Paperclip aria-hidden="true" />附件 {ordinaryAttachments.length}
              </a>
            )}
          </div>
        </div>
      </div>
    </>
  );
  if (linked) return <article className="feed-reading-page">{header}</article>;

  return (
    <article className="feed-reading-page" data-feed-sensitive>
      {header}
      {selectedRevisionId && (
        <Button type="button" variant="outline" size="sm" onClick={() => selectRevision(null)}>
          {currentRevisionId ? '返回最新完整版本' : '返回当前版本'}
        </Button>
      )}

      {selectedRevision && (
        <p className="feed-revision-context">
          正在阅读 {formatDateTime(selectedRevision.observedAt)} 的历史版本
        </p>
      )}

      {state.transitioningTo !== null && state.transitioningTo !== undefined && (
        <p className="feed-revision-context" role="status">
          正在切换通知版本…
        </p>
      )}

      {latestRevisionUnready && newestRevision && (
        <Alert className="feed-revision-alert">
          <AlertTitle>新版本暂未就绪</AlertTitle>
          <AlertDescription>
            {newestRevision.readable ? <>新版本有附件暂时缺失。<Link state={location.state} to={`?revision=${newestRevision.id}`}>阅读新版本</Link></> : <>最新观察版本{newestRevision.state === 'blocked' ? '有必需项未完成' : '仍在核对'}，当前继续显示最后一个完整版本。</>}
          </AlertDescription>
        </Alert>
      )}

      {revision && !canReadRevision && (
        <Alert variant={revision.state === 'blocked' ? 'destructive' : 'default'} className="feed-revision-alert">
          <AlertTitle>{revisionStateLabel(revision.state)}的版本不能作为完整阅读</AlertTitle>
          <AlertDescription>
            正文和附件尚未完整。{partialSnapshot
              ? <a className="feed-text-action" href={partialSnapshot}>查看已保存的网页快照</a>
              : '此版本尚无可读的网页快照。'}
          </AlertDescription>
        </Alert>
      )}

      {canReadRevision && historicalCompleteRevision && ordinaryAttachments.some((attachment) => !attachment.downloadUrl) && (
        <Alert className="feed-revision-alert">
          <AlertTitle>此版本附件暂时缺失</AlertTitle>
          <AlertDescription>
            <Link state={location.state} to={`?revision=${historicalCompleteRevision.id}`}>
              打开已核验的{completeRevisionDirection}完整版本（{formatDateTime(historicalCompleteRevision.observedAt)}）
            </Link>
          </AlertDescription>
        </Alert>
      )}

      {showModes && (
        <nav className="feed-reading-mode" aria-label="阅读方式">
          {!originalOnly && (
            <Button type="button" variant={readingMode === 'text' ? 'default' : 'ghost'}
              size="sm" aria-pressed={readingMode === 'text'} onClick={() => setReadingMode('text')}>
              正文
            </Button>
          )}
          {currentDocument.bodyPdfs.map((attachment, bodyPdfIndex) => {
            const available = isReadablePdf(attachment);
            const selected = readingMode === 'original' && selectedBodyPdf?.id === attachment.id;
            const compactLabel = currentDocument.bodyPdfs.length === 1
              ? '原件 PDF'
              : `原件 PDF ${bodyPdfIndex + 1}`;
            return (
              <Fragment key={attachment.id}>
                <Button
                  type="button"
                  variant={selected ? 'default' : 'ghost'}
                  size="sm"
                  aria-pressed={selected}
                  aria-label={`原件 PDF：${attachment.name}`}
                  aria-describedby={available ? undefined : `body-pdf-unavailable-${attachment.id}`}
                  disabled={!available}
                  title={available ? `原件 PDF：${attachment.name}` : '这个原件还没有可用文件'}
                  onClick={() => {
                    setSelectedBodyPdfId(attachment.id);
                    setReadingMode('original');
                  }}
                >
                  {compactLabel}
                </Button>
                {!available && (
                  <span
                    id={`body-pdf-unavailable-${attachment.id}`}
                    className="feed-reading-mode-warning"
                  >
                    原件文件尚未保存
                  </span>
                )}
              </Fragment>
            );
          })}
          {snapshot}
          {currentDocument.bodyPdfs.length > 1 && selectedBodyPdf && (
            <span className="feed-selected-original">当前原件：{selectedBodyPdf.name}</span>
          )}
          {readingMode === 'text' && selectedBodyPdf?.downloadUrl && (
            <a className="feed-reading-source feed-original-download" href={selectedBodyPdf.downloadUrl} download>
              <Download aria-hidden="true" />
              下载原件 PDF
            </a>
          )}
        </nav>
      )}

      {canReadRevision && readingMode === 'original' && selectedBodyPdf ? (
        <PdfPreview
          articleId={article.id}
          revisionId={revision?.id}
          attachment={selectedBodyPdf}
        />
      ) : (
        <ArticleBody
          article={article}
          canRead={canReadRevision}
          paragraphs={currentDocument.paragraphs}
          textUnavailable={currentDocument.textUnavailable}
          articleId={article.id}
          revisionId={revision?.id}
        />
      )}
      <AttachmentList
        key={revision?.id ?? article.id}
        attachments={ordinaryAttachments}
        canRead={canReadRevision}
        articleId={article.id}
        revisionId={revision?.id}
      />
      <HistorySheet
        open={openPanel === 'history'}
        onOpenChange={(open) => {
          if (!open) setOpenPanel(null);
        }}
        state={revisionState}
        revisions={revisions}
        activeRevisionId={activeRevisionId}
        currentRevisionId={currentRevisionId}
        onSelect={(revisionId) => {
          selectRevision(revisionId);
          setOpenPanel(null);
        }}
        onRetry={() => setHistoryReloadKey((key) => key + 1)}
      />
      <ArchiveSheet
        open={openPanel === 'archive'}
        onOpenChange={(open) => {
          if (!open) setOpenPanel(null);
        }}
        article={article}
        revision={revision ?? selectedRevision}
        canRead={canReadRevision}
        snapshotUrl={canReadRevision ? article.snapshotUrl : partialSnapshot}
        textStatus={originalOnly ? currentDocument.textUnavailable : null}
        requirements={requirements ?? []}
      />
    </article>
  );
}

function HistorySheet({
  open,
  onOpenChange,
  state,
  revisions,
  activeRevisionId,
  currentRevisionId,
  onSelect,
  onRetry,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  state: RevisionListState;
  revisions: ArticleRevisionsResponse['revisions'];
  activeRevisionId?: string;
  currentRevisionId?: string;
  onSelect: (revisionId: string | null) => void;
  onRetry: () => void;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        className="feed-detail-sheet"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          document.querySelector<HTMLButtonElement>('[data-detail-panel="history"]')?.focus();
        }}
      >
        <SheetHeader>
          <SheetTitle>历史版本</SheetTitle>
          <SheetDescription>按存档时间查看通知的不同完整版本。</SheetDescription>
        </SheetHeader>
        <div className="feed-detail-sheet-body">
          {state.kind === 'loading' && <p role="status">正在读取版本历史…</p>}
          {state.kind === 'unauthorized' && (
            <Alert variant="destructive">
              <AlertTitle>需要重新登录</AlertTitle>
              <AlertDescription>
                重新登录后可查看版本历史，当前正文仍可阅读。
                <Button asChild size="sm" variant="outline">
                  <a href="/auth/login">
                    <ExternalLink aria-hidden="true" />
                    重新登录
                  </a>
                </Button>
              </AlertDescription>
            </Alert>
          )}
          {state.kind === 'forbidden' && (
            <Alert variant="destructive">
              <AlertTitle>没有版本历史权限</AlertTitle>
              <AlertDescription>
                当前账号没有查看版本历史的权限，已打开的通知仍可阅读。
                <Button asChild size="sm" variant="outline">
                  <a href="https://auth.cqu.moe/" target="_blank" rel="noreferrer">
                    <ExternalLink aria-hidden="true" />
                    前往 auth.cqu.moe
                  </a>
                </Button>
              </AlertDescription>
            </Alert>
          )}
          {state.kind === 'error' && (
            <Alert variant="destructive">
              <AlertTitle>版本历史加载失败</AlertTitle>
              <AlertDescription>
                当前内容仍可阅读。{state.message}
                <Button type="button" size="sm" variant="outline" onClick={onRetry}>
                  重试历史
                </Button>
              </AlertDescription>
            </Alert>
          )}
          {state.kind === 'not-found' && <p>这篇通知还没有版本记录。</p>}
          {state.kind === 'success' && revisions.length === 0 && <p>这篇通知还没有版本历史。</p>}
          {revisions.length > 0 && (
            <ol className="feed-history-list">
              {revisions.map((item) => {
                const active = item.id === activeRevisionId;
                return (
                  <li key={item.id}>
                    <div>
                      <strong>版本 {item.revisionNo}</strong>
                      <p>{formatDateTime(item.observedAt)} · {changeKindLabel(item.changeKind)}</p>
                      <p>
                        {item.state === 'ready'
                          ? `完整于 ${formatDateTime(item.readyAt)}`
                          : item.state === 'blocked'
                            ? `${item.missingCount} 个必需项未完成`
                            : '仍在归档核对中'}
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant={active ? 'default' : 'outline'}
                      size="sm"
                      disabled={!item.readable}
                      onClick={() => onSelect(active && item.id === currentRevisionId ? null : item.id)}
                    >
                      {active ? '当前查看' : '查看版本'}
                    </Button>
                  </li>
                );
              })}
            </ol>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function ArchiveSheet({
  open,
  onOpenChange,
  article,
  revision,
  canRead,
  requirements,
  snapshotUrl,
  textStatus,
}: {
  textStatus: string | null;
  snapshotUrl: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  article: ArticleDetailResponse['article'];
  revision?: ArticleRevisionsResponse['revisions'][number];
  canRead: boolean;
  requirements: ArticleDetailResponse['requirements'];
}) {
  const requirementRows = requirements ?? [];
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        className="feed-detail-sheet"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          document.querySelector<HTMLButtonElement>('[data-detail-panel="archive"]')?.focus();
        }}
      >
        <SheetHeader>
          <SheetTitle>存档信息</SheetTitle>
          <SheetDescription>核对这篇通知的来源、采集时间和归档产物。</SheetDescription>
        </SheetHeader>
        <div className="feed-detail-sheet-body">
          <dl className="feed-archive-facts">
            <div>
              <dt>来源</dt>
              <dd>{article.sourceName}</dd>
            </div>
            <div>
              <dt>发布时间</dt>
              <dd>{formatPublicationDate(article.publishedAt)}</dd>
            </div>
            {textStatus && <div><dt>文字版</dt><dd>{textStatus}</dd></div>}
            <div>
              <dt>存档时间</dt>
              <dd>{formatDateTime(revision?.observedAt ?? article.capturedAt)}</dd>
            </div>
          </dl>
          <div className="feed-archive-links">
            <Button asChild variant="outline">
              <a href={article.url} target="_blank" rel="noreferrer">
                <ExternalLink aria-hidden="true" />
                原始通知
              </a>
            </Button>
            {!snapshotUrl && <p className="feed-reading-empty">此版本尚无网页快照</p>}
            {snapshotUrl && (
              <Button asChild variant="outline">
                <a href={snapshotUrl} target="_blank" rel="noreferrer">
                  <Archive aria-hidden="true" />
                  原貌存档
                </a>
              </Button>
            )}
            {canRead && article.screenshotUrl && (
              <Button asChild variant="outline">
                <a href={article.screenshotUrl} target="_blank" rel="noreferrer">
                  <ExternalLink aria-hidden="true" />
                  网页截图
                </a>
              </Button>
            )}
          </div>
          {requirementRows.length > 0 && (
            <section aria-labelledby="feed-requirements-title">
              <h3 id="feed-requirements-title">版本产物</h3>
              <ul className="feed-archive-requirements">
                {requirementRows.map((requirement) => (
                  <li key={requirement.slotKey}>
                    <p>
                      {requirementTitle(requirement)} · {requirement.required ? '必需' : '可选'} ·{' '}
                      {requirementStateLabel(requirement.state)}
                    </p>
                    {requirement.errorCode && (
                      <p className="feed-requirement-error">
                        {requirementErrorLabel(requirement.errorCode)}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

const ArticleBody = memo(function ArticleBody({
  article,
  canRead,
  paragraphs,
  textUnavailable,
  articleId,
  revisionId,
}: {
  article: ArticleDetailResponse['article'];
  canRead: boolean;
  paragraphs: string[];
  textUnavailable: string | null;
  articleId: string;
  revisionId?: string;
}) {
  if (!canRead) return null;
  if (article.ocr?.pages.length) {
    return <Suspense fallback={<p role="status">正在加载文字版…</p>}>
      <OcrReading articleId={articleId} revisionId={revisionId} ocr={article.ocr}
        htmlBody={article.readingTables.length ? <TableProse text={article.ocr.htmlText || article.bodyText}
          tables={article.readingTables} tablesOnly={!article.ocr.htmlText} /> : undefined} />
    </Suspense>;
  }

  if (textUnavailable) {
    return (
      <section className="feed-reading-body feed-reading-text-unavailable" aria-labelledby="feed-reading-body-title">
        <h2 id="feed-reading-body-title" className="sr-only">通知正文</h2>
        <p className="feed-reading-empty">{textUnavailable}</p>
      </section>
    );
  }

  return (
    <section className="feed-reading-body" aria-labelledby="feed-reading-body-title">
      <h2 id="feed-reading-body-title" className="sr-only">通知正文</h2>
      {article.readingTables.length > 0 ? <TableProse text={article.bodyText} tables={article.readingTables} /> : paragraphs.length > 0 ? paragraphs.map((paragraph, index) => (
        <p key={index}>{paragraph}</p>
      )) : (
        <p className="feed-reading-empty">这个版本还没有可发布的完整正文。</p>
      )}
    </section>
  );
});

function PdfPreview({
  articleId,
  revisionId,
  attachment,
}: {
  articleId: string;
  revisionId?: string;
  attachment: ReadablePdfAttachment;
}) {
  return (
    <iframe
      className={attachment.role === 'body-pdf' ? 'feed-pdf-frame feed-body-pdf-frame' : 'feed-pdf-frame'}
      src={pdfReaderUrl(articleId, attachment, revisionId) ?? attachment.url}
      title={`${attachment.name} PDF 预览`}
    >
      <p>
        当前浏览器不支持内嵌 PDF。请
        <a href={attachment.url}>直接打开 PDF</a>。
      </p>
    </iframe>
  );
}

function AttachmentList({
  attachments,
  canRead,
  articleId,
  revisionId,
}: {
  attachments: Attachment[];
  canRead: boolean;
  articleId: string;
  revisionId?: string;
}) {
  if (!canRead || attachments.length === 0) return null;

  return (
    <section className="feed-attachment-section" id="notice-attachments" aria-labelledby="feed-attachments-title">
      <div className="feed-attachment-heading-row">
        <h2 id="feed-attachments-title">附件</h2>
        <span>{attachments.length} 份</span>
      </div>
      <ol className="feed-attachment-list">
        {attachments.map((attachment) => (
          <AttachmentRow
            key={attachment.id}
            attachment={attachment}
            articleId={articleId}
            revisionId={revisionId}
          />
        ))}
      </ol>
    </section>
  );
}

function AttachmentRow({
  attachment,
  articleId,
  revisionId,
}: {
  attachment: Attachment;
  articleId: string;
  revisionId?: string;
}) {
  const [preview, setPreview] = useState(false);
  const format = attachmentFormat(attachment);
  const pdf = isReadablePdf(attachment) ? attachment : null;
  return (
    <li className="feed-attachment-row">
      <FileText className="feed-attachment-icon" aria-hidden="true" />
      <div className="feed-attachment-content">
        {attachment.downloadUrl ? (
          <h3>
            <a href={attachment.downloadUrl} download>{attachment.name}</a>
          </h3>
        ) : (
          <h3>{attachment.name}</h3>
        )}
        <p>
          {format} · {attachment.downloadUrl ? formatBytes(attachment.bytes) : '暂时缺失'}
        </p>
      </div>
      {pdf && (
        <Button variant="outline" size="sm" type="button" aria-expanded={preview}
          aria-label={`${preview ? '收起预览' : '预览'} ${attachment.name}`} onClick={() => setPreview(!preview)}>
          {preview ? '收起预览' : '预览'}
        </Button>
      )}
      {preview && pdf && (
        <PdfPreview articleId={articleId} revisionId={revisionId} attachment={pdf} />
      )}
    </li>
  );
}
