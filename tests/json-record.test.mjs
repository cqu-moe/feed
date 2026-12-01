import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isRecord } from '../shared/json-record.mjs';

test('browser and Worker decoders accept objects and reject every other JSON shape', () => {
  for (const value of [null, undefined, [], ['field'], true, 1, 'text']) {
    assert.equal(isRecord(value), false);
  }
  assert.equal(isRecord({}), true);
  assert.equal(isRecord(Object.create(null)), true);
});
