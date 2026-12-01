import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

function checkOwnership(markdown, tables) {
  const lines = markdown.split(/\r?\n/).map(line => line.trim());
  const header = lines.findIndex(line => /^\|\s*状态\s*\|\s*写入所有权与验证点\s*\|?$/.test(line));
  assert.notEqual(header, -1, 'D1 ownership table is missing');
  const documented = [];
  for (const line of lines.slice(header + 2)) {
    if (!line.startsWith('|')) break;
    const [, names, responsibility] = line.split('|');
    assert.ok(responsibility?.trim(), `Missing writing responsibility for ${names.trim()}`);
    documented.push(...Array.from(names.matchAll(/`([a-z_0-9]+)`/g), match => match[1]));
  }
  assert.deepEqual(documented.sort(), tables);
}

test('every migrated D1 table has a documented writing boundary', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const migrations = new URL('../migrations/', import.meta.url);
    for (const name of readdirSync(migrations).filter(name => name.endsWith('.sql')).sort()) {
      db.exec(readFileSync(new URL(name, migrations), 'utf8'));
    }
    const tables = db.prepare("SELECT name FROM pragma_table_list WHERE type IN ('table','virtual') AND name NOT GLOB 'sqlite_*' ORDER BY name").all();
    const map = readFileSync(new URL('../docs/architecture/current.md', import.meta.url), 'utf8');
    checkOwnership(map, tables.map(table => table.name));
  } finally {
    db.close();
  }
});

test('an ownership row requires a writing responsibility as well as its table names', () => {
  const header = '| 状态 | 写入所有权与验证点 |\n| --- | --- |\n';
  const names = ['tasks'];
  checkOwnership(header + '| `tasks` | 运行时领取任务。 |\n\n| `other` | another section |', names);
  for (const row of ['| `tasks` |   |', '| `tasks` |']) {
    assert.throws(() => checkOwnership(header + row, names), /Missing writing responsibility.*tasks/);
  }
});
