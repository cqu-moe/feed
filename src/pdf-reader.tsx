import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { Button, PageState } from '@cqu-moe/ui';
import { ChevronLeft, ChevronRight, Download, Minus, Plus, RotateCcw } from 'lucide-react';
import * as pdfjs from 'pdfjs-dist';
import { EventBus, LinkTarget, PDFLinkService, PDFViewer } from 'pdfjs-dist/web/pdf_viewer.mjs';
import { captureFeedEvent } from './telemetry';
import { usePageTitle } from './components';
import 'pdfjs-dist/web/pdf_viewer.css';
import './pdf-reader.css';

pdfjs.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url,
).toString();

const options = {
  cMapUrl: '/pdfjs/cmaps/',
  cMapPacked: true,
  standardFontDataUrl: '/pdfjs/standard_fonts/',
  wasmUrl: '/pdfjs/wasm/',
  iccUrl: '/pdfjs/iccs/',
};

type ReaderError = { title: string; description: string };

function describeDocumentError(error: unknown): ReaderError {
  const title = 'PDF 暂时无法预览';
  if (error instanceof pdfjs.ResponseException) {
    if (error.status === 401) return { title, description: '文件会话已失效，请重新登录后再打开此 PDF。' };
    if (error.status === 403) return { title, description: '当前访问权益不允许读取此 PDF。' };
    if (error.status === 404) return { title, description: 'PDF 文件不存在或暂时不可用，请重试预览。' };
  }
  if (error instanceof pdfjs.InvalidPDFException) {
    return { title, description: 'PDF 文件已损坏或无法解析，请重试预览。' };
  }
  return { title, description: '请确认登录仍有效，或下载原文件阅读。' };
}

export default function PdfReader() {
  const { articleId: revisionArticleId, id: legacyArticleId, revisionId, filename = '' } = useParams();
  const articleId = revisionArticleId ?? legacyArticleId ?? '';
  const valid = /^[a-f0-9]{24}$/.test(articleId)
    && (revisionId === undefined || /^[A-Za-z0-9_-]+$/.test(revisionId))
    && /^attachment-\d+\.pdf$/.test(filename);
  usePageTitle(valid ? `${filename} · PDF 阅读器` : '未找到 PDF');
  const file = revisionId
    ? `/api/articles/${articleId}/revisions/${encodeURIComponent(revisionId)}/files/${filename}`
    : `/api/files/${articleId}/${filename}`;

  if (!valid) return <PageState state="not-found" title="未找到 PDF" description="请从通知附件列表打开文件。" />;
  return <ArchivedPdf key={file} file={file} articleId={articleId} revisionId={revisionId} />;
}

function ArchivedPdf({ file, articleId, revisionId }: { file: string; articleId: string; revisionId?: string }) {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const documentId = useId();
  const container = useRef<HTMLDivElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const opened = useRef(false);
  const [viewer, setViewer] = useState<PDFViewer | null>(null);
  const [scale, setScale] = useState(1);
  const [error, setError] = useState<ReaderError | null>(null);
  const pageCount = viewer?.pagesCount ?? 0;
  const page = pageFrom(params, pageCount);

  // Toolbar jumps push a history entry. Scrolling and PDF destinations only
  // replace the current URL. Back/forward must never reload the same document.
  useLayoutEffect(() => {
    if (viewer && viewer.currentPageNumber !== page) viewer.currentPageNumber = page;
  }, [viewer, page]);

  useEffect(() => {
    if (error) {
      setViewer(null);
      return;
    }
    const startedAt = performance.now();
    const controller = new AbortController();
    const { signal } = controller;
    const eventBus = new EventBus();
    const linkService = new PDFLinkService({
      eventBus, externalLinkTarget: LinkTarget.BLANK, externalLinkRel: 'noopener noreferrer',
      ignoreDestinationZoom: true,
    });
    const config = {
      container: container.current!, eventBus, linkService, abortSignal: signal,
      removePageBorders: true,
      annotationMode: pdfjs.AnnotationMode.ENABLE,
      annotationEditorMode: pdfjs.AnnotationEditorType.DISABLE,
      imageResourcesPath: '/pdfjs/images/',
    };
    const pdf = new PDFViewer(config);
    linkService.setViewer(pdf);
    const task = pdfjs.getDocument({ ...options, url: file });

    let fittingWidth = false;
    function syncPage() {
      if (fittingWidth) return;
      // Back already changed the browser URL while the list loader is pending.
      if (window.location.pathname !== pathname) return;
      const search = `?page=${pdf.currentPageNumber}`;
      if (window.location.search !== search) void navigate({ search }, { replace: true });
    }
    eventBus.on('pagesinit', () => {
      pdf.currentScaleValue = 'page-width';
      const target = pageFrom(new URLSearchParams(window.location.search), pdf.pagesCount);
      if (target !== 1) pdf.currentPageNumber = target;
      syncPage();
      eventBus.on('pagechanging', syncPage, { signal });
      setViewer(pdf);
    }, { signal });
    eventBus.on('scalechanging', ({ scale }: { scale: number }) => setScale(scale), { signal });
    eventBus.on('pagerendered', ({ error, pageNumber }: { error?: unknown; pageNumber: number }) => {
      if (error) setError({
        title: 'PDF 页面暂时无法呈现',
        description: `第 ${pageNumber} 页绘制失败，请重试预览，或下载原文件阅读。`,
      });
    }, { signal });
    window.addEventListener('resize', () => {
      if (pdf.currentScaleValue !== 'page-width') {
        pdf.update();
        return;
      }
      // PDF.js may anchor scaling to the tail of the previous page. Keep
      // transient page changes out of history until visibility settles.
      const current = pdf.currentPageNumber;
      fittingWidth = true;
      try {
        pdf.currentScaleValue = 'page-width';
        // Height-only resizes change visibility without triggering a scale update.
        pdf.update();
        // Assigning even the same page would discard the in-page offset.
        if (pdf.currentPageNumber !== current) {
          pdf.currentPageNumber = current;
          pdf.update();
        }
      } finally {
        fittingWidth = false;
      }
    }, { signal });

    task.promise.then(document => {
      if (signal.aborted) return;
      linkService.setDocument(document);
      pdf.setDocument(document);
      if (!opened.current && window.self === window.top) {
        opened.current = true;
        captureFeedEvent('feed_item_opened', {
          operation: 'pdf_read', flow: 'reading', stage: 'opened', outcome: 'success',
          operation_id: crypto.randomUUID(), attempt_id: crypto.randomUUID(),
          article_id: articleId, revision_id: revisionId ?? null,
          content_kind: 'pdf', ocr_used: false, revision_state: 'ready',
          duration_ms: Math.round(performance.now() - startedAt),
          duration_basis: 'content_request_to_readable_response',
        });
      }
      return pdf.pagesPromise;
    }).catch(reason => {
      if (!signal.aborted) setError(describeDocumentError(reason));
    });
    return () => {
      controller.abort();
      // PDF.js uses null to detach the document, missing in its type declaration.
      // @ts-expect-error pdfjs-dist 6.3 only declares the attach overload.
      pdf.setDocument(null);
      void task.destroy();
    };
  }, [file, articleId, revisionId, error, navigate, pathname]);

  useEffect(() => {
    const element = toolbar.current;
    if (!element || 'focusGroup' in HTMLElement.prototype) return;
    const items = Array.from(element.querySelectorAll<HTMLElement>('button, a[href]'));
    items.forEach((control, index) => { control.tabIndex = index === 0 ? 0 : -1; });
    const handleFocusIn = (event: FocusEvent) => {
      const index = items.indexOf(event.target as HTMLElement);
      if (index < 0) return;
      items.forEach((control, itemIndex) => { control.tabIndex = itemIndex === index ? 0 : -1; });
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      const currentIndex = items.indexOf(event.target as HTMLElement);
      if (currentIndex < 0 || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const rtl = getComputedStyle(element).direction === 'rtl';
      const step = event.key === 'ArrowRight' ? (rtl ? -1 : 1)
        : event.key === 'ArrowLeft' ? (rtl ? 1 : -1) : 0;
      const nextIndex = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : (currentIndex + step + items.length) % items.length;
      items[nextIndex]?.focus();
    };
    element.addEventListener('focusin', handleFocusIn);
    element.addEventListener('keydown', handleKeyDown);
    return () => {
      element.removeEventListener('focusin', handleFocusIn);
      element.removeEventListener('keydown', handleKeyDown);
      items.forEach(control => { control.tabIndex = 0; });
    };
  }, []);

  function goToPage(page: number) {
    if (page >= 1 && page <= pageCount) setParams({ page: String(page) });
  }

  function zoom(steps: number) {
    viewer?.updateScale({ steps, origin: [window.innerWidth / 2, window.innerHeight / 2] });
  }

  return (
    <main className="feed-reader" aria-label="已存档的 PDF 阅读器">
      <div
        className="feed-reader-toolbar"
        ref={toolbar}
        role="toolbar"
        aria-label="PDF 翻页、缩放和下载"
        aria-controls={documentId}
        {...({ focusgroup: 'toolbar wrap' } as { focusgroup: string })}
      >
        <div className="feed-reader-toolbar-group" role="group" aria-label="翻页">
          <Button
            variant="ghost"
            size="icon-sm"
            type="button"
            aria-label="上一页"
            title="上一页"
            aria-disabled={page <= 1}
            onClick={() => { if (page > 1) goToPage(page - 1); }}
          >
            <ChevronLeft aria-hidden="true" />
          </Button>
          <span className="feed-reader-page-status" aria-live="polite">{page} / {pageCount || '—'}</span>
          <Button
            variant="ghost"
            size="icon-sm"
            type="button"
            aria-label="下一页"
            title="下一页"
            aria-disabled={!pageCount || page >= pageCount}
            onClick={() => { if (pageCount && page < pageCount) goToPage(page + 1); }}
          >
            <ChevronRight aria-hidden="true" />
          </Button>
        </div>
        <span className="feed-reader-toolbar-divider" role="separator" aria-orientation="vertical" />
        <div className="feed-reader-toolbar-group" role="group" aria-label="缩放">
          <Button
            variant="ghost"
            size="icon-sm"
            type="button"
            aria-label="缩小"
            title="缩小"
            aria-disabled={!viewer}
            onClick={() => zoom(-1)}
          >
            <Minus aria-hidden="true" />
          </Button>
          <Button
            className="feed-reader-zoom-reset"
            variant="ghost"
            size="sm"
            type="button"
            aria-label={`还原缩放，适应宽度，当前 ${Math.round(scale * 100)}%`}
            title="适应宽度"
            onClick={() => { if (viewer) viewer.currentScaleValue = 'page-width'; }}
          >
            <RotateCcw aria-hidden="true" />
            <span>{Math.round(scale * 100)}%</span>
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            type="button"
            aria-label="放大"
            title="放大"
            aria-disabled={!viewer}
            onClick={() => zoom(1)}
          >
            <Plus aria-hidden="true" />
          </Button>
        </div>
        <span className="feed-reader-toolbar-divider" role="separator" aria-orientation="vertical" />
        <Button asChild variant="ghost" size="sm">
          <a href={`${file}?download=1`} download aria-label="下载" title="下载 PDF">
            <Download aria-hidden="true" />
            <span className="feed-reader-download-label">下载</span>
          </a>
        </Button>
      </div>
      <div className="feed-reader-body">
        {error ? (
          <PageState
            state="error" title={error.title} description={error.description}
            action={<>
              <Button onClick={() => setError(null)}>重试预览</Button>
              <Button asChild variant="outline"><a href={`${file}?download=1`} download>下载 PDF</a></Button>
            </>}
          />
        ) : (
          <div ref={container} className="feed-reader-document" id={documentId} role="region"
            aria-label="PDF 连续阅读" tabIndex={0} aria-busy={!viewer}>
            <div className="pdfViewer" />
          </div>
        )}
        {!viewer && !error && <p className="feed-reader-loading" role="status">正在读取已存档的 PDF…</p>}
      </div>
    </main>
  );
}

function pageFrom(params: URLSearchParams, count: number) {
  const page = Number(params.get('page'));
  return Number.isSafeInteger(page) && page >= 1 && count ? Math.min(page, count) : 1;
}
