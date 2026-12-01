import { test } from 'node:test';
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { storeTextObject, verifyObject } from '../worker/archive-objects.mjs';

test('existing objects keep their published address and verified checksum', async () => {
  const hash = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  const key = 'objects/sha256/ba/ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  const stored = { key, size: 3, checksums: { sha256: Buffer.from(hash, 'hex') } };
  const env = { ARCHIVE: { async head(requested) {
    assert.equal(requested, key);
    return stored;
  } } };

  const descriptor = await storeTextObject(env, 'abc');
  assert.equal(descriptor.r2Key, key);
  assert.equal(descriptor.sha256, hash);
  assert.equal((await verifyObject(env, descriptor)).byteSize, 3);
  await assert.rejects(verifyObject(env, { ...descriptor, r2Key: 'another/key' }), /Invalid immutable object reference/);
});

test('the immutable R2 namespace belongs to archive-objects', () => {
  const owners = globSync('worker/**/*.{mjs,mts,js,ts}')
    .filter(path => readFileSync(path, 'utf8').includes('objects/sha256/'));
  assert.deepEqual(owners, ['worker/archive-objects.mjs']);
});
