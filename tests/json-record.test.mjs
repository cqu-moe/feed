import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';
import { isRecord } from '../shared/json-record.mjs';

test('browser and Worker decoders accept objects and reject other JSON shapes', () => {
  for (const value of [null, undefined, [], ['field'], true, 0, 1, '', 'text']) assert.equal(isRecord(value), false);
  assert.equal(isRecord({}), true);
  assert.equal(isRecord(Object.create(null)), true);
});

function expression(source) {
  return ts.createSourceFile('guard.ts', source, ts.ScriptTarget.Latest, true).statements[0].expression;
}

// These are the original decoder expressions. Each x must be the same property path.
const truthyGuard = expression("x && typeof x === 'object' && !Array.isArray(x)");
const guards = [
  truthyGuard,
  expression("!x || typeof x !== 'object' || Array.isArray(x)"),
  expression("typeof x === 'object' && x !== null && !Array.isArray(x)"),
  expression("x !== null && typeof x === 'object' && !Array.isArray(x)"),
  expression("Boolean(x) && typeof x === 'object' && !Array.isArray(x)"),
];

function propertyPath(node) {
  if (ts.isParenthesizedExpression(node)) return propertyPath(node.expression);
  if (ts.isIdentifier(node)) return node.text;
  if (!ts.isPropertyAccessExpression(node) || node.questionDotToken || !ts.isIdentifier(node.name)) return null;
  const base = propertyPath(node.expression);
  return base && base + '.' + node.name.text;
}

function matches(node, pattern, subject) {
  if (ts.isParenthesizedExpression(node)) return matches(node.expression, pattern, subject);
  if (ts.isIdentifier(pattern) && pattern.text === 'x') {
    const path = propertyPath(node);
    if (!path || (subject.path && subject.path !== path)) return false;
    subject.path = path;
    return true;
  }
  if (node.kind !== pattern.kind) return false;
  if (ts.isIdentifier(pattern) || ts.isStringLiteral(pattern)) return node.text === pattern.text;
  const actual = node.getChildren();
  const expected = pattern.getChildren();
  return actual.length === expected.length && actual.every((child, i) => matches(child, expected[i], subject));
}

function consumedAsBoolean(node) {
  for (let current = node; current.parent; current = current.parent) {
    const parent = current.parent;
    if (ts.isParenthesizedExpression(parent)) continue;
    if (ts.isBinaryExpression(parent) && [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken].includes(parent.operatorToken.kind)) continue;
    if (ts.isIfStatement(parent) || ts.isWhileStatement(parent) || ts.isDoStatement(parent)) return parent.expression === current;
    if (ts.isConditionalExpression(parent) || ts.isForStatement(parent)) return parent.condition === current;
    if (ts.isPrefixUnaryExpression(parent)) return parent.operator === ts.SyntaxKind.ExclamationToken;
    return ts.isCallExpression(parent) && ts.isIdentifier(parent.expression) && parent.expression.text === 'Boolean'
      && parent.arguments.length === 1 && parent.arguments[0] === current;
  }
  return false;
}

function inlinedGuards(source, name = 'snippet.tsx') {
  const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
  const findings = [];
  function visit(node) {
    if (ts.isBinaryExpression(node)) {
      for (const pattern of guards) {
        if (node.operatorToken.kind !== pattern.operatorToken.kind) continue;
        const subject = {};
        if (matches(node, pattern, subject) && (pattern !== truthyGuard || consumedAsBoolean(node))) {
          const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
          findings.push(`${name}:${line + 1} (${subject.path})`);
          break;
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return findings;
}

test('Worker and browser decoders use the shared record guard', async () => {
  const offenders = [];
  for (const root of ['worker', 'src']) {
    const directory = new URL(`../${root}/`, import.meta.url);
    for (const name of await readdir(directory, { recursive: true })) {
      if (!/\.(?:[cm]?[jt]s|[jt]sx)$/.test(name) || /\.(?:d|test|spec)\.[^.]+$/.test(name)) continue;
      offenders.push(...inlinedGuards(await readFile(new URL(name, directory), 'utf8'), `${root}/${name}`));
    }
  }
  assert.deepEqual(offenders, [], 'use isRecord from shared/json-record.mjs');
});

test('the gate recognizes the original decoder guards in their actual contexts', () => {
  for (const code of [
    'return typeof value === "object" && value !== null && !Array.isArray(value);',
    "const record = (v: unknown) => v !== null && typeof v === 'object' && !Array.isArray(v);",
    "return Boolean(v) && typeof v === 'object' && !Array.isArray(v);",
    "if (!cmd.data.item || typeof cmd.data.item !== 'object' || Array.isArray(cmd.data.item) || !ok) reject();",
    "return data && typeof data === 'object' && !Array.isArray(data) ? data : null;",
    "if (enabled || (data && typeof data === 'object' && !Array.isArray(data))) accept();",
    "const enabled = Boolean(ok && (data && typeof data === 'object' && !Array.isArray(data)));",
  ]) assert.equal(inlinedGuards(code).length, 1, code);
});

test('the gate leaves values, unrelated predicates and non-code text alone', () => {
  const truthy = "data && typeof data === 'object' && !Array.isArray(data)";
  for (const code of [
    'return ' + truthy, 'const enabled = (' + truthy + ') && flag;',
    'return flag || (' + truthy + ');', 'const note = ' + JSON.stringify(truthy), '// if (' + truthy + ')',
    '<div title="!data || typeof data !== \'object\' || Array.isArray(data)" />',
    "if (!data || typeof other !== 'object' || Array.isArray(data)) reject();",
    "if (!data || typeof data !== 'object' || custom.isArray(data)) reject();",
    "if (!data || typeof data !== 'object' || Array.isArray(data.items)) reject();",
    "if (!data?.item || typeof data?.item !== 'object' || Array.isArray(data?.item)) reject();",
    "if (!data || typeof data !== 'object') reject();",
  ]) assert.deepEqual(inlinedGuards(code), [], code);
});
