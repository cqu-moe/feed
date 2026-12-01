import { test } from 'node:test';
import assert from 'node:assert/strict';
import {markdownToPlainText, ocrBytes, readBoundedJson} from '../worker/ocr-provider-shared.mjs';

const decoder = encoded => JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(encoded));

test('ocrBytes accepts ArrayBuffer and typed-array views without copying or losing the view offset', () => {
  const backing = new Uint8Array([0xff, 0x25, 0x50, 0x44, 0x46, 0x00]);
  const view = backing.subarray(1, 5);
  assert.equal(ocrBytes(view, 'OCR'), view);
  const fromBuffer = ocrBytes(view.buffer, 'OCR');
  assert.equal(fromBuffer.byteLength, 6);
  const fromView = ocrBytes(new DataView(backing.buffer, 1, 4), 'OCR');
  assert.deepEqual([...fromView], [0x25, 0x50, 0x44, 0x46]);
  assert.throws(() => ocrBytes('text', 'TextIn OCR'), /^Error: TextIn OCR bytes must be an ArrayBuffer or typed array$/);
});

test('readBoundedJson enforces declared and streamed limits, cancels, and hands raw bytes to the caller before decoding', async () => {
  await assert.rejects(
    () => readBoundedJson(new Response('{}', {headers: {'Content-Length': '9'}}), {maxBytes: 8, provider: 'Test OCR', decode: decoder}),
    /^Error: Test OCR response exceeds 8 bytes$/,
  );

  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"a":1}'));
      controller.enqueue(new Uint8Array(8));
    },
    cancel() {
      cancelled = true;
    },
  });
  const seen = [];
  await assert.rejects(
    () => readBoundedJson(new Response(stream), {
      maxBytes: 8,
      provider: 'Test OCR',
      decode: decoder,
      onRawBody: async bytes => { seen.push(bytes.byteLength); },
    }),
    /exceeds 8 bytes/,
  );
  assert.equal(cancelled, true);
  assert.deepEqual(seen, []);

  const raw = [];
  const payload = await readBoundedJson(Response.json({ok: true}), {
    maxBytes: 1024,
    provider: 'Test OCR',
    decode: decoder,
    onRawBody: async bytes => { raw.push(bytes); },
  });
  assert.deepEqual(payload, {ok: true});
  assert.equal(raw.length, 1);
  assert.deepEqual(raw[0], new TextEncoder().encode('{"ok":true}'));
});

test('markdownToPlainText collapses Markdown structure and decodes entities for both provider dialects', () => {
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
  assert.equal(
    markdownToPlainText(markdown),
    '标题 引用 粗体 斜体 删除 代码 列表项 链接 有序项 粗体 <安全> & \'引号\' 中 甲 乙 1 2',
  );
  assert.equal(markdownToPlainText('值 \\| 分隔 \\\\ 符号'), '值 \\ 分隔 \\\\ 符号');
  assert.equal(markdownToPlainText('值 \\| 分隔 \\\\ 符号', {unescapeBackslashes: true}), '值 分隔 \\ 符号');
  assert.equal(markdownToPlainText('&#x1f600; &#128512; &#x110000;'), '😀 😀');
});
