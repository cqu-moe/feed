import assert from 'node:assert/strict';
import test from 'node:test';
import {createOutboxDispatcher} from '../worker/outbox-dispatch.mjs';
import {parseHttpsUrl} from '../worker/source-url.mjs';
import {ValidationError} from '../worker/utils.mjs';

test('source and outbox validation errors share their type, name and HTTP status', async () => {
  const expected = {constructor: ValidationError, name: 'ValidationError', status: 400};
  assert.throws(() => parseHttpsUrl('invalid', 'origin'), expected);
  await assert.rejects(createOutboxDispatcher({}).dispatchOutbox('invalid'), expected);
});
