import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readingRequestState } from '../src/api.ts';

test('reading pages preserve data, authorization, missing article and retry feedback', () => {
  assert.deepEqual(readingRequestState({ ok: true, data: [] }), { kind: 'success', data: [] });
  for (const [status, kind] of [[401, 'unauthorized'], [403, 'forbidden'], [404, 'not-found']]) {
    assert.deepEqual(readingRequestState({ ok: false, status, message: 'detail' }), { kind });
  }
  for (const status of [0, 400, 503]) {
    assert.deepEqual(readingRequestState({ ok: false, status, message: '稍后重试' }), { kind: 'error', message: '稍后重试' });
  }
});
