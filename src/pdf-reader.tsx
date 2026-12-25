import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'react-router';
import { Button, PageState } from '@cqu-moe/ui';
import { ChevronLeft, ChevronRight, Download, Minus, Plus, RotateCcw } from 'lucide-react';
import { Document, Page, pdfjs } from 'react-pdf';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { captureFeedEvent } from './telemetry';
import { usePageTitle } from './components';
import 'react-pdf/dist/Page/AnnotationLayer.css';
import 'react-pdf/dist/Page/TextLayer.css';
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
  isEvalSupported: false,
};

type PageGeometry = { width: number; height: number };
type PageMetric = PageGeometry & { top: number; left: number };
type ViewportSize = { width: number; height: number };
type ReadingAnchor = { pageNumber: number; xRatio: number; yRatio: number };
type ReaderError = { title: string; description: string };

const DEFAULT_PAGE_GEOMETRY: PageGeometry = { width: 612, height: 792 };
const MAX_DEVICE_PIXEL_RATIO = 2;

function readPage(value: string | null): number {
  const page = Number.parseInt(value ?? '1', 10);
  return Number.isSafeInteger(page) && page >= 1 ? page : 1;
}

function clampPage(page: number, pageCount: number): number {
  return Math.min(Math.max(1, page), Math.max(1, pageCount));
}

function sameSize(left: ViewportSize, right: ViewportSize): boolean {
  return left.width === right.width && left.height === right.height;
}

function firstPageEndingAfter(metrics: PageMetric[], position: number): number {
  let low = 0;
  let high = metrics.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    const metric = metrics[middle];
    if (metric.top + metric.height <= position) low = middle + 1;
    else high = middle;
  }
  return low;
}

function yieldToMain(): Promise<void> {
  const scheduler = (window as Window & { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (scheduler?.yield) return scheduler.yield();
  return new Promise(resolve => window.setTimeout(resolve, 0));
}

function describeDocumentError(error: unknown): ReaderError {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const title = 'PDF 暂时无法预览';
  if (/(^|[^0-9])401([^0-9]|$)|unauthorized/i.test(message)) {
    return { title, description: '文件会话已失效，请重新登录后再打开此 PDF。' };
  }
  if (/(^|[^0-9])403([^0-9]|$)|forbidden/i.test(message)) {
    return { title, description: '当前访问权益不允许读取此 PDF。' };
  }
  if (/(^|[^0-9])404([^0-9]|$)|not found|missing pdf/i.test(message)) {
    return { title, description: 'PDF 文件不存在或暂时不可用，请重试预览。' };
  }
  if (/invalidpdf|invalid pdf|pdf ?structure|parse error/i.test(message)) {
    return { title, description: 'PDF 文件已损坏或无法解析，请重试预览。' };
  }
  return { title, description: '请确认登录仍有效，或下载原文件阅读。' };
}

export default function PdfReader() {
  const { articleId: revisionArticleId, id: legacyArticleId, revisionId, filename = '' } = useParams();
  const articleId = revisionArticleId ?? legacyArticleId ?? '';
  const [params, setParams] = useSearchParams();
  const documentId = useId();
  const requestedPage = readPage(params.get('page'));
  const container = useRef<HTMLDivElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const pageRefs = useRef<(HTMLDivElement | null)[]>([]);
  const pageMetrics = useRef<PageMetric[]>([]);
  const containerSize = useRef<ViewportSize>({ width: 0, height: 0 });
  const scrollFrame = useRef<number | null>(null);
  const anchor = useRef<ReadingAnchor | null>(null);
  const programmaticUrlPage = useRef<number | null>(null);
  const navigationPage = useRef<number | null>(null);
  const navigateToPage = useRef<(pageNumber: number) => void>(() => {});
  const documentVersion = useRef(0);
  const pdfDocument = useRef<PDFDocumentProxy | null>(null);
  const geometryRequests = useRef(new Map<number, Promise<PageGeometry>>());
  const fallbackGeometry = useRef<PageGeometry | null>(null);
  const initialPage = useRef<number | null>(null);
  const positioned = useRef(false);
  const backgroundStarted = useRef(false);
  const [viewport, setViewportSize] = useState<ViewportSize>({ width: 640, height: 720 });
  const [scale, setScale] = useState(1);
  const [pageCount, setPageCount] = useState(0);
  const [geometries, setGeometries] = useState<Array<PageGeometry | null>>([]);
  const [page, setPage] = useState(requestedPage);
  const [renderWindow, setRenderWindow] = useState({ first: 1, last: 1 });
  const [readerError, setReaderError] = useState<ReaderError | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [positionedInDom, setPositionedInDom] = useState(false);
  const openOperation = useRef<{ id: string; attemptId: string; startedAt: number }>({
    id: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    startedAt: performance.now(),
  });
  const openCompleted = useRef(false);

  const valid = /^[a-f0-9]{24}$/.test(articleId)
    && (revisionId === undefined || /^[A-Za-z0-9_-]+$/.test(revisionId))
    && /^attachment-\d+\.pdf$/.test(filename);
  usePageTitle(valid ? `${filename} · PDF 阅读器` : '未找到 PDF');
  const file = revisionId
    ? `/api/articles/${articleId}/revisions/${encodeURIComponent(revisionId)}/files/${filename}`
    : `/api/files/${articleId}/${filename}`;

  const pageLayout = useMemo(() => geometries.map(geometry => {
    const pageGeometry = geometry ?? fallbackGeometry.current ?? DEFAULT_PAGE_GEOMETRY;
    const width = Math.max(80, Math.round(viewport.width * scale));
    return { width, height: Math.round(width * pageGeometry.height / pageGeometry.width) };
  }), [geometries, viewport, scale]);

  const captureAnchor = (): ReadingAnchor | null => {
    const element = container.current;
    const metrics = pageMetrics.current;
    if (!element || !metrics.length) return null;
    const centerX = element.scrollLeft + containerSize.current.width / 2;
    const centerY = element.scrollTop + containerSize.current.height / 2;
    let target: ReadingAnchor | null = null;
    let nearestDistance = Number.POSITIVE_INFINITY;
    const nearest = firstPageEndingAfter(metrics, centerY);
    for (const index of [nearest - 1, nearest, nearest + 1]) {
      const metric = metrics[index];
      if (!metric) continue;
      const xRatio = (centerX - metric.left) / metric.width;
      const yRatio = (centerY - metric.top) / metric.height;
      const distance = Math.abs(xRatio - 0.5) + Math.abs(yRatio - 0.5);
      if (distance < nearestDistance) {
        nearestDistance = distance;
        target = {
          pageNumber: index + 1,
          xRatio: Math.min(Math.max(xRatio, 0), 1),
          yRatio: Math.min(Math.max(yRatio, 0), 1),
        };
      }
    }
    return target;
  };

  function applyRenderWindow(firstVisible: number, lastVisible: number) {
    if (!pageCount) return;
    const nextWindow = {
      first: Math.max(1, firstVisible - 1),
      last: Math.min(pageCount, lastVisible + 1),
    };
    setRenderWindow(current => (
      current.first === nextWindow.first && current.last === nextWindow.last ? current : nextWindow
    ));
  }

  function syncPageToUrl(targetPage: number, replace = true) {
    if (params.get('page') === String(targetPage)) {
      if (navigationPage.current === targetPage) navigationPage.current = null;
      return;
    }
    programmaticUrlPage.current = targetPage;
    const search = new URLSearchParams(params);
    search.set('page', String(targetPage));
    setParams(search, { replace });
  }

  function updateVisiblePage() {
    const element = container.current;
    const metrics = pageMetrics.current;
    if (!element || !metrics.length) return;
    const visibleTop = element.scrollTop;
    const visibleBottom = visibleTop + containerSize.current.height;
    const firstVisible = firstPageEndingAfter(metrics, visibleTop);
    let lastVisible = Math.max(0, firstVisible);
    let target = 0;
    let largestArea = 0;
    for (let index = firstVisible; index < metrics.length; index += 1) {
      const metric = metrics[index];
      if (metric.top >= visibleBottom) break;
      lastVisible = index;
      const bottom = metric.top + metric.height;
      const area = Math.max(0, Math.min(bottom, visibleBottom) - Math.max(metric.top, visibleTop));
      if (area > largestArea) {
        largestArea = area;
        target = index + 1;
      }
    }
    if (!target) return;
    setPage(target);
    applyRenderWindow(firstVisible + 1, lastVisible + 1);
    if (navigationPage.current !== target) syncPageToUrl(target);
  }

  function handleScroll() {
    if (scrollFrame.current !== null) return;
    scrollFrame.current = requestAnimationFrame(() => {
      scrollFrame.current = null;
      updateVisiblePage();
    });
  }

  function scrollToPage(targetPage: number) {
    const element = container.current;
    const metric = pageMetrics.current[targetPage - 1];
    if (!element) return;
    if (metric) {
      element.scrollTop = metric.top;
      return;
    }
    const pageElement = pageRefs.current[targetPage - 1];
    if (pageElement) {
      element.scrollTop += pageElement.getBoundingClientRect().top
        - element.getBoundingClientRect().top - element.clientTop;
    }
  }

  function scrollToAnchor(savedAnchor: ReadingAnchor) {
    const element = container.current;
    const metric = pageMetrics.current[savedAnchor.pageNumber - 1];
    if (!element || !metric) return;
    element.scrollTop = metric.top + savedAnchor.yRatio * metric.height - element.clientHeight / 2;
    element.scrollLeft = metric.left + savedAnchor.xRatio * metric.width - element.clientWidth / 2;
  }

  function goToPage(nextPage: number) {
    if (!pageCount) return;
    const target = clampPage(nextPage, pageCount);
    navigationPage.current = target;
    setPage(target);
    applyRenderWindow(target, target);
    scrollToPage(target);
    syncPageToUrl(target, false);
  }

  function zoom(nextScale: number) {
    const currentAnchor = captureAnchor();
    if (currentAnchor) anchor.current = currentAnchor;
    setScale(nextScale);
  }

  function resetDocumentState() {
    if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current);
    scrollFrame.current = null;
    anchor.current = null;
    pdfDocument.current = null;
    geometryRequests.current.clear();
    fallbackGeometry.current = null;
    initialPage.current = null;
    backgroundStarted.current = false;
    positioned.current = false;
    pageMetrics.current = [];
    pageRefs.current = [];
    setReaderError(null);
    setPageCount(0);
    setGeometries([]);
    setPage(requestedPage);
    setRenderWindow({ first: 1, last: 1 });
    setPositionedInDom(false);
  }

  function retryDocument() {
    documentVersion.current += 1;
    resetDocumentState();
    setReloadNonce(current => current + 1);
  }

  async function fetchGeometry(pdf: PDFDocumentProxy, pageNumber: number, version: number) {
    const cached = geometryRequests.current.get(pageNumber);
    if (cached) return cached;
    const request = pdf.getPage(pageNumber).then((pdfPage: PDFPageProxy) => {
      const dimensions = pdfPage.getViewport({ scale: 1 });
      const geometry = { width: dimensions.width, height: dimensions.height };
      if (documentVersion.current === version && !fallbackGeometry.current) {
        fallbackGeometry.current = geometry;
      }
      return geometry;
    });
    geometryRequests.current.set(pageNumber, request);
    request.catch(() => {
      if (geometryRequests.current.get(pageNumber) === request) {
        geometryRequests.current.delete(pageNumber);
      }
    });
    return request;
  }

  function mergeGeometries(version: number, updates: Map<number, PageGeometry>) {
    if (documentVersion.current !== version) return;
    const mergedUpdates = new Map(updates);
    if (positioned.current) anchor.current = captureAnchor();
    setGeometries(current => {
      if (!current.length) return current;
      let next: Array<PageGeometry | null> | null = null;
      for (const [pageNumber, geometry] of mergedUpdates) {
        const existing = current[pageNumber - 1];
        if (existing?.width === geometry.width && existing.height === geometry.height) continue;
        next ??= current.slice();
        next[pageNumber - 1] = geometry;
      }
      return next ?? current;
    });
  }

  function failReader(error: ReaderError) {
    // Rendering the error unmounts Document. Invalidate pending geometry work
    // before react-pdf destroys the worker used by getPage().
    documentVersion.current += 1;
    pdfDocument.current = null;
    geometryRequests.current.clear();
    if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current);
    scrollFrame.current = null;
    setReaderError(current => current ?? error);
  }

  function handleGeometryError(version: number) {
    if (documentVersion.current !== version) return;
    failReader({
      title: 'PDF 页面信息暂时无法读取',
      description: '请重试预览，或下载原文件阅读。',
    });
  }

  function ensureGeometry(pdf: PDFDocumentProxy, pageNumber: number, version: number) {
    if (geometries[pageNumber - 1]) return;
    void fetchGeometry(pdf, pageNumber, version)
      .then(geometry => mergeGeometries(version, new Map([[pageNumber, geometry]])))
      .catch(() => handleGeometryError(version));
  }

  async function prefetchGeometries(pdf: PDFDocumentProxy, version: number, targetPage: number) {
    const batchSize = Math.max(16, Math.ceil(pdf.numPages / 8));
    const batch = new Map<number, PageGeometry>();
    try {
      for (let distance = 1; distance < pdf.numPages; distance += 1) {
        for (const pageNumber of [targetPage - distance, targetPage + distance]) {
          if (pageNumber < 1 || pageNumber > pdf.numPages || pageNumber === targetPage) continue;
          const geometry = await fetchGeometry(pdf, pageNumber, version);
          if (documentVersion.current !== version) return;
          batch.set(pageNumber, geometry);
          if (batch.size >= batchSize) {
            mergeGeometries(version, batch);
            batch.clear();
            await yieldToMain();
            if (documentVersion.current !== version) return;
          }
        }
      }
      if (batch.size) mergeGeometries(version, batch);
    } catch {
      handleGeometryError(version);
    }
  }

  function handlePageRenderSuccess(renderedPage: { pageNumber: number }) {
    const pdf = pdfDocument.current;
    if (backgroundStarted.current || !pdf || pdf.loadingTask.destroyed) return;
    backgroundStarted.current = true;
    void prefetchGeometries(pdf, documentVersion.current, renderedPage.pageNumber);
  }

  useEffect(() => {
    const element = container.current;
    if (!element) return;
    const observer = new ResizeObserver(entries => {
      const rect = entries[0]?.contentRect;
      if (!rect) return;
      const nextSize = {
        width: Math.max(180, Math.round(rect.width)),
        height: Math.max(180, Math.round(rect.height)),
      };
      anchor.current = captureAnchor();
      setViewportSize(current => (sameSize(current, nextSize) ? current : nextSize));
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    documentVersion.current += 1;
    resetDocumentState();
    programmaticUrlPage.current = null;
    navigationPage.current = null;
    openOperation.current = { id: crypto.randomUUID(), attemptId: crypto.randomUUID(), startedAt: performance.now() };
    openCompleted.current = false;
  }, [articleId, revisionId, filename]);

  useEffect(() => () => {
    if (scrollFrame.current !== null) cancelAnimationFrame(scrollFrame.current);
    documentVersion.current += 1;
  }, []);

  useEffect(() => {
    navigateToPage.current = goToPage;
  });

  useLayoutEffect(() => {
    const metrics: PageMetric[] = [];
    for (let index = 0; index < pageLayout.length; index += 1) {
      const pageElement = pageRefs.current[index];
      if (!pageElement) continue;
      metrics.push({
        top: pageElement.offsetTop,
        left: pageElement.offsetLeft,
        width: pageElement.offsetWidth,
        height: pageElement.offsetHeight,
      });
    }
    pageMetrics.current = metrics;
    const element = container.current;
    if (element) {
      containerSize.current = { width: element.clientWidth, height: element.clientHeight };
    }
    const target = initialPage.current;
    if (!positioned.current && target && geometries[target - 1]) {
      scrollToPage(target);
      positioned.current = true;
      setPositionedInDom(true);
      return;
    }
    const savedAnchor = anchor.current;
    if (savedAnchor) {
      scrollToAnchor(savedAnchor);
      anchor.current = null;
    }
  }, [pageLayout, pageCount, geometries]);

  useEffect(() => {
    if (!pageCount || !positionedInDom) return;
    const target = clampPage(requestedPage, pageCount);
    if (programmaticUrlPage.current === target) {
      programmaticUrlPage.current = null;
      navigationPage.current = null;
      return;
    }
    if (navigationPage.current === target) {
      navigationPage.current = null;
      return;
    }
    setPage(target);
    applyRenderWindow(target, target);
    scrollToPage(target);
    if (params.get('page') !== String(target)) {
      programmaticUrlPage.current = target;
      const search = new URLSearchParams(params);
      search.set('page', String(target));
      setParams(search, { replace: true });
    }
  }, [requestedPage, pageCount, positionedInDom]);

  useEffect(() => {
    const pdf = pdfDocument.current;
    if (readerError || !pdf || pdf.loadingTask.destroyed) return;
    const version = documentVersion.current;
    for (let pageNumber = renderWindow.first; pageNumber <= renderWindow.last; pageNumber += 1) {
      ensureGeometry(pdf, pageNumber, version);
    }
  }, [renderWindow, geometries, readerError]);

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

  async function handleDocumentLoad(pdf: PDFDocumentProxy) {
    const version = documentVersion.current;
    pdfDocument.current = pdf;
    geometryRequests.current.clear();
    fallbackGeometry.current = null;
    backgroundStarted.current = false;
    positioned.current = false;
    const target = clampPage(requestedPage, pdf.numPages);
    initialPage.current = target;
    setPageCount(pdf.numPages);
    setGeometries(Array(pdf.numPages).fill(null));
    setPage(target);
    setRenderWindow({
      first: Math.max(1, target - 1),
      last: Math.min(pdf.numPages, target + 1),
    });

    if (!openCompleted.current && window.self === window.top) {
      const operation = openOperation.current;
      captureFeedEvent('feed_item_opened', {
        operation: 'pdf_read',
        flow: 'reading',
        stage: 'opened',
        outcome: 'success',
        operation_id: operation.id,
        attempt_id: operation.attemptId,
        article_id: articleId,
        revision_id: revisionId ?? null,
        content_kind: 'pdf',
        ocr_used: false,
        revision_state: 'ready',
        duration_ms: Math.max(0, Math.round(performance.now() - operation.startedAt)),
        duration_basis: 'content_request_to_readable_response',
      });
      openCompleted.current = true;
    }

    try {
      const geometry = await fetchGeometry(pdf, target, version);
      mergeGeometries(version, new Map([[target, geometry]]));
    } catch {
      handleGeometryError(version);
    }
  }

  function handleDocumentLoadError(error: unknown) {
    failReader(describeDocumentError(error));
  }

  if (!valid) {
    return (
      <PageState
        state="not-found"
        title="未找到 PDF"
        description="请从通知附件列表打开文件。"
      />
    );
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
            aria-disabled={scale <= 0.6}
            onClick={() => { if (scale > 0.6) zoom(Math.max(0.6, scale - 0.2)); }}
          >
            <Minus aria-hidden="true" />
          </Button>
          <Button
            className="feed-reader-zoom-reset"
            variant="ghost"
            size="sm"
            type="button"
            aria-label={`还原缩放，当前 ${Math.round(scale * 100)}%`}
            title="还原到 100%"
            onClick={() => { if (scale !== 1) zoom(1); }}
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
            aria-disabled={scale >= 2}
            onClick={() => { if (scale < 2) zoom(Math.min(2, scale + 0.2)); }}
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
      <div
        className="feed-reader-document"
        id={documentId}
        ref={container}
        role="region"
        aria-label="PDF 连续阅读"
        aria-busy={!readerError && pageCount > 0 && !positionedInDom}
        data-feed-ready={positionedInDom}
        tabIndex={0}
        onScroll={handleScroll}
      >
        {readerError && (
          <PageState
            state="error"
            title={readerError.title}
            description={readerError.description}
            action={
              <>
                <Button onClick={retryDocument}>重试预览</Button>
                <Button asChild variant="outline">
                  <a href={`${file}?download=1`} download>下载 PDF</a>
                </Button>
              </>
            }
          />
        )}
        {!readerError && (
          <Document
            key={reloadNonce}
            file={file}
            options={options}
            suspense={false}
            onLoadSuccess={handleDocumentLoad}
            onLoadError={handleDocumentLoadError}
            onItemClick={({ pageNumber }) => navigateToPage.current(pageNumber)}
            loading={<p role="status">正在读取已存档的 PDF…</p>}
            error={
              <PageState
                state="error"
                title="PDF 暂时无法预览"
                description="请确认登录仍有效，或下载原文件阅读。"
                action={
                  <>
                    <Button onClick={retryDocument}>重试预览</Button>
                    <Button asChild variant="outline">
                      <a href={`${file}?download=1`} download>下载 PDF</a>
                    </Button>
                  </>
                }
              />
            }
            externalLinkTarget="_blank"
            externalLinkRel="noopener noreferrer"
          >
            {pageLayout.map((layout, index) => {
              const pageNumber = index + 1;
              const hasGeometry = Boolean(geometries[index]);
              const isRendered = hasGeometry && pageNumber >= renderWindow.first && pageNumber <= renderWindow.last;
              return (
                <div
                  key={pageNumber}
                  className="feed-reader-page"
                  aria-label={`PDF 第 ${pageNumber} 页`}
                  data-feed-page-state={isRendered ? 'rendered' : hasGeometry ? 'placeholder' : 'pending'}
                  style={{ width: layout.width, height: layout.height }}
                  ref={element => {
                    pageRefs.current[index] = element;
                  }}
                >
                  {isRendered ? (
                    <Page
                      pageNumber={pageNumber}
                      width={layout.width}
                      devicePixelRatio={Math.min(window.devicePixelRatio || 1, MAX_DEVICE_PIXEL_RATIO)}
                      renderTextLayer
                      renderAnnotationLayer
                      onRenderSuccess={handlePageRenderSuccess}
                      onRenderError={() => failReader({
                        title: 'PDF 页面暂时无法呈现',
                        description: `第 ${pageNumber} 页绘制失败，请重试预览，或下载原文件阅读。`,
                      })}
                      loading={<p role="status">正在呈现第 {pageNumber} 页…</p>}
                    />
                  ) : (
                    <p>{hasGeometry ? `第 ${pageNumber} 页` : `正在读取第 ${pageNumber} 页…`}</p>
                  )}
                </div>
              );
            })}
          </Document>
        )}
        {!readerError && pageCount > 0 && !positionedInDom && (
          <p className="feed-reader-loading" role="status">正在定位第 {initialPage.current ?? page} 页…</p>
        )}
      </div>
    </main>
  );
}
