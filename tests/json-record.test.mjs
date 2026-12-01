import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { isRecord } from '../shared/json-record.mjs';

test('browser and Worker decoders accept objects and reject every other JSON shape', () => {
  for (const value of [null, undefined, [], ['field'], true, 1, 'text']) {
    assert.equal(isRecord(value), false);
  }
  assert.equal(isRecord({}), true);
  assert.equal(isRecord(Object.create(null)), true);
});

// The same variable negated three times is exactly !isRecord(variable).
// Two-condition checks, different variables and optional chains are different
// semantics and must stay in place.
const subject = String.raw`(\w+(?:\.\w+)*)`;
const negatedRecord = new RegExp(String.raw`(!${subject}\s*\|\|\s*typeof\s+\2\s*!==\s*['"]object['"]\s*\|\|\s*Array\.isArray\(\2\))`, 'g');
const positiveRecord = new RegExp(String.raw`(?<![!&|])(${subject}\s*&&\s*typeof\s+\2\s*===\s*['"]object['"]\s*&&\s*!\s*Array\.isArray\(\2\))`, 'g');

test('Worker modules do not re-inline the exact three-condition record check', async () => {
  const files = (await readdir(new URL('../worker/', import.meta.url), { recursive: true }))
    .filter((name) => name.endsWith('.mjs') && !name.endsWith('.test.mjs'));
  const offenders = [];
  for (const name of files) {
    const source = await readFile(new URL(`../worker/${name}`, import.meta.url), 'utf8');
    for (const pattern of [negatedRecord, positiveRecord]) {
      for (const match of source.matchAll(pattern)) offenders.push(`${name}: ${match[1]}`);
    }
  }
  assert.deepEqual(offenders, [], 'use isRecord from shared/json-record.mjs instead');
});

test('the anti-reinline check leaves different semantics alone', () => {
  const kept = [
    '!payload || typeof payload !== "object"',                    // no array exclusion
    '!payload || typeof data !== "object" || Array.isArray(payload)', // different variables
    '!a.b || typeof a.c !== "object" || Array.isArray(a.b)',     // different property paths
    '!output?.pages || typeof output?.pages !== "object" || Array.isArray(output?.pages)', // optional chain
    'Array.isArray(payload)',                                     // array check only
    'payload && typeof payload === "object"',                    // no array exclusion
    'output?.inputHash !== requirement.inputHash || !Array.isArray(output.pages)', // unrelated array guard
  ];
  for (const source of kept) {
    assert.equal([...source.matchAll(negatedRecord)].length, 0, source);
    assert.equal([...source.matchAll(positiveRecord)].length, 0, source);
  }
  const replaced = [
    '!payload || typeof payload !== "object" || Array.isArray(payload)',
    'payload && typeof payload === "object" && !Array.isArray(payload)',
    '!command.evidence || typeof command.evidence !== "object" || Array.isArray(command.evidence)',
    'config.target && typeof config.target === "object" && !Array.isArray(config.target)',
  ];
  for (const source of replaced) {
    assert.equal([...source.matchAll(negatedRecord)].length + [...source.matchAll(positiveRecord)].length, 1, source);
  }
});
