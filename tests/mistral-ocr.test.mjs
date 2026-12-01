import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OCR_MODELS, mistralOcr } from '../worker/mistral-ocr.mjs';

const pdf = new TextEncoder().encode('%PDF-1.7\nCQU notice fixture');
const env = { MISTRAL_API_KEY: 'test-mistral-key' };

function ocrResponse({ pages, model = 'mistral-ocr-4-1', pagesProcessed = pages.length }) {
  return {
    model,
    pages,
    usage_info: { pages_processed: pagesProcessed, doc_size_bytes: pdf.byteLength },
  };
}

async function withFetch(mockFetch, action) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mockFetch;
  try {
    return await action();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test('Mistral OCR sends bounded inline PDF requests and expands page table text', async () => {
  const calls = [];
  const result = await withFetch(async (request, options) => {
    calls.push({ request, options });
    return Response.json(ocrResponse({
      pages: [
        {
          index: 2,
          markdown: '第二页 ![img-0.jpeg](img-0.jpeg) [通知](https://example.comnotice) **强调**',
          tables: [],
        },
        {
          index: 0,
          markdown: '第一页 [tbl-3.html](tbl-3.html) [tbl-1.html](tbl-1.html)',
          tables: [{id:'tbl-1.html',content:'末尾表格'}, {id:'tbl-3.html',content: '| 姓名 | 学号 |\n|---|---|\n| 张三 | 20260001 |', format: 'markdown' }],
        },
      ],
    }));
  }, () => mistralOcr(env, { bytes: pdf.buffer, pages: [2, 0], model: 'mistral-ocr-4-1' }));

  assert.equal(calls.length, 1);
  assert.equal(calls[0].request, 'https://api.mistral.ai/v1/ocr');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer test-mistral-key');
  assert.equal(calls[0].options.signal instanceof AbortSignal, true);

  const body = JSON.parse(calls[0].options.body);
  assert.equal(body.model, 'mistral-ocr-4-1');
  assert.deepEqual(body.pages, [0, 2]);
  assert.deepEqual(Object.keys(body).sort(), ['document', 'include_image_base64', 'model', 'pages', 'table_format']);
  assert.equal(body.table_format, null);
  assert.equal(body.include_image_base64, false);
  assert.equal(body.document.type, 'document_url');
  assert.equal(atob(body.document.document_url.slice('data:application/pdf;base64,'.length)), new TextDecoder().decode(pdf));
  assert.doesNotMatch(Object.keys(body).join(' '), /annotation/i);

  assert.deepEqual(result.pages.map((page) => page.index), [0, 2]);
  assert.equal(result.requestedModel, 'mistral-ocr-4-1');
  assert.equal(result.model, 'mistral-ocr-4-1');
  assert.equal(result.estimatedUsd, 0.008);
  assert.ok(result.elapsedMs >= 0);
  assert.match(result.pages[0].text, /张三 20260001/);
  assert.match(result.pages[0].markdown,/张三.*20260001[\s\S]*末尾表格/);
  assert.doesNotMatch(result.pages[0].markdown,/tbl-/);
  assert.match(result.pages[1].text, /第二页 通知 强调/);
  assert.doesNotMatch(result.pages[1].text, /example\.com|img-0|!\[|\]\(/);
});

test('Mistral OCR rejects unsafe model, page, and PDF input before HTTP', async () => {
  await assert.rejects(() => mistralOcr(env, { bytes: pdf.buffer, pages: [0], model: 'mistral-ocr-latest' }), /Unsupported/);
  await assert.rejects(() => mistralOcr(env, { bytes: pdf.buffer, pages: [0], model: 'constructor' }), /Unsupported/);
  await assert.rejects(() => mistralOcr(env, { bytes: pdf.buffer, pages: [0, 0], model: 'mistral-ocr-2512' }), /duplicated/);
  await assert.rejects(() => mistralOcr(env, { bytes: pdf.buffer, pages: ['0'], model: 'mistral-ocr-2512' }), /non-negative integers/);
  await assert.rejects(() => mistralOcr(env, { bytes: pdf.buffer, pages: [-1], model: 'mistral-ocr-2512' }), /non-negative integers/);
  await assert.rejects(() => mistralOcr(env, { bytes: new TextEncoder().encode('not a pdf'), pages: [0], model: 'mistral-ocr-2512' }), /%PDF/);
});

test('Mistral OCR surfaces bounded provider errors and validates returned page usage', async () => {
  await withFetch(async () => Response.json({ message: 'rate limited' }, { status: 429 }), async () => {
    await assert.rejects(
      () => mistralOcr(env, { bytes: pdf.buffer, pages: [0], model: 'mistral-ocr-2512' }),
      /Mistral OCR HTTP 429: rate limited/,
    );
  });

  const malformedResponses = [
    ocrResponse({ pages: [{ index: 0, markdown: 'only page' }], pagesProcessed: 0 }),
    ocrResponse({ pages: [{ index: 0, markdown: 'only page' }, { index: 1, markdown: 'second page' }], pagesProcessed: 1 }),
    ocrResponse({ pages: [{ index: 1, markdown: 'wrong page' }] }),
    ocrResponse({ pages: [{ index: 0, markdown: 'one' }, { index: 0, markdown: 'duplicate' }] }),
    ocrResponse({ pages: [{ index: 0, markdown: 'one' }, { index: 1, markdown: 'extra' }] }),
  ];
  for (const payload of malformedResponses) {
    await withFetch(async () => Response.json(payload), async () => {
      await assert.rejects(() => mistralOcr(env, { bytes: pdf.buffer, pages: [0], model: 'mistral-ocr-2512' }));
    });
  }
});

test('Mistral OCR rejects responses larger than the transport bound before parsing', async () => {
  await withFetch(async () => new Response('{}', {
    headers: { 'Content-Length': String(8 * 1024 * 1024 + 1) },
  }), async () => {
    await assert.rejects(
      () => mistralOcr(env, { bytes: pdf.buffer, pages: [0], model: 'mistral-ocr-2512' }),
      /exceeds 8 MiB/,
    );
  });
});

test('Mistral OCR bounds streamed responses, cancels the reader, and keeps its own decode error policy', async () => {
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"model":"mistral-ocr-2512"'));
      controller.enqueue(new Uint8Array(8 * 1024 * 1024));
    },
    cancel() {
      cancelled = true;
    },
  });
  await withFetch(async () => new Response(stream), async () => {
    await assert.rejects(
      () => mistralOcr(env, { bytes: pdf.buffer, pages: [0], model: 'mistral-ocr-2512' }),
      /exceeds 8 MiB/,
    );
  });
  assert.equal(cancelled, true);

  // Unlike TextIn, Mistral decodes outside its JSON try/catch, so invalid UTF-8 surfaces unchanged.
  await withFetch(async () => new Response(new Uint8Array([0xff, 0xfe])), async () => {
    await assert.rejects(
      () => mistralOcr(env, { bytes: pdf.buffer, pages: [0], model: 'mistral-ocr-2512' }),
      error => error instanceof TypeError && !/invalid JSON/.test(error.message),
    );
  });

  for (const body of ['not json', '{"a":1,}']) {
    await withFetch(async () => new Response(body), async () => {
      await assert.rejects(
        () => mistralOcr(env, { bytes: pdf.buffer, pages: [0], model: 'mistral-ocr-2512' }),
        /invalid JSON/,
      );
    });
  }
});

test('Mistral OCR accepts ArrayBuffer and typed-array views with a provider-specific size error', async () => {
  await withFetch(async () => Response.json(ocrResponse({ pages: [{ index: 0, markdown: 'view' }] })), async () => {
    const padded = new Uint8Array(pdf.byteLength + 8);
    padded.set(pdf, 4);
    const view = padded.subarray(4, 4 + pdf.byteLength);
    const result = await mistralOcr(env, { bytes: view, pages: [0], model: 'mistral-ocr-2512' });
    assert.equal(result.pages[0].text, 'view');
  });

  await assert.rejects(
    () => mistralOcr(env, { bytes: 'not bytes', pages: [0], model: 'mistral-ocr-2512' }),
    /^Error: OCR bytes must be an ArrayBuffer or typed array$/,
  );

  const oversized = new Uint8Array(12 * 1024 * 1024 + 1);
  oversized.set(pdf.subarray(0, 4));
  await assert.rejects(
    () => mistralOcr(env, { bytes: oversized, pages: [0], model: 'mistral-ocr-2512' }),
    /exceeds 12 MiB/,
  );
  await assert.rejects(
    () => mistralOcr(env, { bytes: new Uint8Array(), pages: [0], model: 'mistral-ocr-2512' }),
    /PDF is empty/,
  );
});

test('Mistral OCR Markdown plain text keeps table cells, unwraps links, strips emphasis and comments, and decodes entities', async () => {
  const markdown = [
    '# 标题',
    '',
    '> 引用 **粗体** *斜体* ~~删除~~ `代码`',
    '',
    '- 列表项 [链接](https://example.com/a) ![图片](img.png)',
    '1. 有序项 <b>粗体</b> &lt;安全&gt; &amp; &#39;引号&#39; &#x4e2d;',
    '<!-- 注释 -->',
    '',
    '| 甲 | 乙 |',
    '| --- | --- |',
    '| 1 | 2 |',
  ].join('\n');
  await withFetch(async () => Response.json(ocrResponse({ pages: [{ index: 0, markdown }] })), async () => {
    const result = await mistralOcr(env, { bytes: pdf.buffer, pages: [0], model: 'mistral-ocr-2512' });
    assert.equal(result.pages[0].markdown, markdown);
    assert.equal(
      result.pages[0].text,
      '标题 引用 粗体 斜体 删除 代码 列表项 链接 有序项 粗体 <安全> & \'引号\' 中 甲 乙 1 2',
    );
  });
});

test('Mistral OCR preserves literal backslashes in plain text output', async () => {
  const markdown = 'A \\| B \\\\ C \\\\| D';
  await withFetch(async () => Response.json(ocrResponse({ pages: [{ index: 0, markdown }] })), async () => {
    const result = await mistralOcr(env, { bytes: pdf.buffer, pages: [0], model: 'mistral-ocr-2512' });
    assert.equal(result.pages[0].text, 'A \\ B \\\\ C \\\\ D');
  });
});

test('OCR model catalogue contains the exact OCR 3 and OCR 4.1 identifiers and prices', () => {
  assert.deepEqual(OCR_MODELS, {
    'mistral-ocr-2512': { label: 'OCR 3', usdPerPage: 0.002 },
    'mistral-ocr-4-1': { label: 'OCR 4.1', usdPerPage: 0.004 },
  });
});
