import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, 'migrate_source_schools.mjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'castalia-school-migration-'));
const dbPath = path.join(tmp, 'memory.sqlite');
const mapPath = path.join(tmp, 'school_of.json');
let pass = 0, fail = 0;
const check = (name, condition, detail = '') => {
  if (condition) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name}${detail ? `: ${detail}` : ''}`); }
};
const run = (...args) => spawnSync(process.execPath, [SCRIPT, '--db', dbPath, '--school-map', mapPath, ...args], { encoding: 'utf8' });

try {
  fs.writeFileSync(mapPath, JSON.stringify({ 'Book A': 'school-a', 'Book B': 'school-b' }));
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE memory (
    id TEXT PRIMARY KEY, text TEXT NOT NULL, project TEXT, mem_type TEXT,
    metadata TEXT, is_active INTEGER DEFAULT 1
  )`);
  db.prepare('INSERT INTO memory(id,text,project,mem_type,metadata) VALUES(?,?,?,?,?)').run(
    'a', '原文甲', 'corpus', 'reference', JSON.stringify({ book: 'Book A', domain: 'collection', chunk: 7 }));
  db.prepare('INSERT INTO memory(id,text,project,mem_type,metadata) VALUES(?,?,?,?,?)').run(
    'b', '原文乙', 'corpus', 'reference', JSON.stringify({ book: 'Book B', domain: 'collection', chunk: 2 }));
  db.prepare('INSERT INTO memory(id,text,project,mem_type,metadata) VALUES(?,?,?,?,?)').run(
    'c', 'ordinary memory', 'corpus', 'general', '{}');
  db.close();

  const dry = run();
  check('default run is read-only', dry.status === 0 && /"mode": "dry-run"/.test(dry.stdout), dry.stderr);
  let verify = new Database(dbPath, { readonly: true });
  check('dry-run does not change metadata', verify.prepare("SELECT count(*) c FROM memory WHERE json_extract(metadata,'$.school') IS NOT NULL").get().c === 0);
  verify.close();

  const applied = run('--apply');
  check('apply succeeds and creates backup', applied.status === 0 && /\.bak-school-/.test(applied.stdout), applied.stderr);
  verify = new Database(dbPath, { readonly: true });
  const migrated = verify.prepare("SELECT id,metadata FROM memory WHERE mem_type='reference' ORDER BY id").all();
  const a = JSON.parse(migrated[0].metadata);
  const b = JSON.parse(migrated[1].metadata);
  check('rows get exact school and source anchor', a.school === 'school-a' && a.sourceAnchor === 'Book A#7' && b.school === 'school-b' && b.sourceAnchor === 'Book B#2');
  check('text hashes are SHA-256', /^[a-f0-9]{64}$/.test(a.textSha256) && /^[a-f0-9]{64}$/.test(b.textSha256));
  check('school lookup index is created', !!verify.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_knowledge_school_active'").get());
  verify.close();

  const again = run('--apply');
  check('repeat apply is idempotent and creates no backup', again.status === 0
    && /"plannedUpdates": 0/.test(again.stdout) && !/"backup": "/.test(again.stdout), again.stderr);

  const conflictDbPath = path.join(tmp, 'conflict.sqlite');
  const conflictDb = new Database(conflictDbPath);
  conflictDb.exec(`CREATE TABLE memory (id TEXT PRIMARY KEY, text TEXT, project TEXT, mem_type TEXT, metadata TEXT, is_active INTEGER)`);
  conflictDb.prepare('INSERT INTO memory VALUES(?,?,?,?,?,?)').run('x', '原文', 'corpus', 'reference', JSON.stringify({ book: 'Book A', domain: 'collection', chunk: 1, school: 'school-b' }), 1);
  conflictDb.close();
  const conflict = spawnSync(process.execPath, [SCRIPT, '--db', conflictDbPath, '--school-map', mapPath, '--apply'], { encoding: 'utf8' });
  check('conflicting school labels block apply', conflict.status === 2 && /"conflicts"/.test(conflict.stdout));
  check('blocked apply creates no backup', fs.readdirSync(tmp).every(name => !name.startsWith('conflict.sqlite.bak-school-')));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
