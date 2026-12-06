#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { pathToFileURL } from 'node:url';

function parseArgs(argv) {
  const args = { apply: false, overwriteConflicts: false };
  for (let i = 0; i < argv.length; i++) {
    const value = argv[i];
    if (value === '--apply') args.apply = true;
    else if (value === '--overwrite-conflicts') args.overwriteConflicts = true;
    else if (value === '--db' || value === '--school-map') {
      if (!argv[i + 1]) throw new Error(`${value} requires a path`);
      args[value === '--db' ? 'dbPath' : 'schoolMapPath'] = path.resolve(argv[++i]);
    } else if (value === '--help' || value === '-h') args.help = true;
    else throw new Error(`Unknown argument: ${value}`);
  }
  return args;
}

function normalizedBook(value) {
  return String(value || '').normalize('NFKC').toLowerCase().replace(/[\s\u3000·・]/g, '');
}

function registryIndex(schoolMap) {
  const exact = new Map();
  const normalized = new Map();
  for (const [book, rawSchool] of Object.entries(schoolMap)) {
    const school = typeof rawSchool === 'string' ? rawSchool.trim() : '';
    if (!book || !school) throw new Error('Invalid school registry entry');
    exact.set(book, school);
    const key = normalizedBook(book);
    const previous = normalized.get(key);
    if (previous && (previous.school !== school || previous.sourceKey !== book)) {
      throw new Error(`Ambiguous normalized book key: ${previous.sourceKey} / ${book}`);
    }
    normalized.set(key, { school, sourceKey: book });
  }
  return { exact, normalized };
}

function resolveBook(book, index) {
  if (index.exact.has(book)) return { school: index.exact.get(book), sourceKey: book };
  return index.normalized.get(normalizedBook(book)) || null;
}

function inspectDatabase(db, index, overwriteConflicts = false) {
  const rows = db.prepare(`
    SELECT id, text, metadata FROM memory
    WHERE mem_type = 'reference'
    ORDER BY id
  `).all();
  const result = {
    rows: rows.length,
    plannedUpdates: 0,
    alreadyCurrent: 0,
    unmapped: [],
    conflicts: [],
    bySchool: {},
    legacyDomains: {},
    updates: [],
  };
  // sourceAnchor = sourceKey#chunk。同一本书装了两种底本（如四库本 + 殆知阁本）时，
  // 两个版本的 chunk 序号会重合 → 锚点相同但正文不同。这里只统计、不阻断（存量库
  // 已有这种记录），让 dry-run 直接把歧义暴露出来，避免把「锚点存在」误当成「唯一」。
  const anchorCounts = new Map();

  for (const row of rows) {
    let metadata;
    try { metadata = JSON.parse(row.metadata || '{}'); }
    catch { result.unmapped.push({ id: row.id, reason: 'invalid metadata JSON' }); continue; }
    const book = String(metadata.book || '').trim();
    const mapped = resolveBook(book, index);
    if (!mapped) { result.unmapped.push({ id: row.id, book: book || null, reason: 'book not in school registry' }); continue; }
    const chunk = Number(metadata.chunk);
    if (!Number.isInteger(chunk) || chunk < 0) {
      result.unmapped.push({ id: row.id, book, reason: 'missing non-negative chunk number' });
      continue;
    }
    if (metadata.school && metadata.school !== mapped.school) {
      result.conflicts.push({ id: row.id, book, stored: metadata.school, mapped: mapped.school });
      if (!overwriteConflicts) continue;
    }
    const anchor = `${mapped.sourceKey}#${chunk}`;
    anchorCounts.set(anchor, (anchorCounts.get(anchor) || 0) + 1);
    const patch = {
      school: mapped.school,
      sourceKey: mapped.sourceKey,
      sourceAnchor: anchor,
      textSha256: crypto.createHash('sha256').update(String(row.text || ''), 'utf8').digest('hex'),
    };
    const changed = Object.entries(patch).some(([key, value]) => metadata[key] !== value);
    if (changed) result.plannedUpdates++;
    else result.alreadyCurrent++;
    result.bySchool[mapped.school] = (result.bySchool[mapped.school] || 0) + 1;
    const oldDomain = String(metadata.domain || '(missing)');
    result.legacyDomains[oldDomain] = (result.legacyDomains[oldDomain] || 0) + 1;
    if (changed) result.updates.push({ id: row.id, metadata: { ...metadata, ...patch } });
  }

  const duplicateAnchors = [...anchorCounts.entries()].filter(([, count]) => count > 1);
  result.duplicateAnchors = duplicateAnchors.length;
  result.duplicateAnchorRows = duplicateAnchors.reduce((n, [, count]) => n + count, 0);
  result.duplicateAnchorSample = duplicateAnchors.slice(0, 10).map(([anchor, count]) => ({ anchor, rows: count }));
  return result;
}

function timestamp() {
  return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: node scripts/migrate_source_schools.mjs --db <memory.sqlite> --school-map <school_of.json> [--apply] [--overwrite-conflicts]');
    console.log('Default mode is read-only. --apply creates a SQLite backup before writing.');
    return 0;
  }
  if (!args.dbPath || !args.schoolMapPath) throw new Error('Both --db and --school-map are required');
  const schoolMapBytes = fs.readFileSync(args.schoolMapPath);
  const schoolMap = JSON.parse(schoolMapBytes.toString('utf8'));
  const index = registryIndex(schoolMap);
  const db = new Database(args.dbPath, { readonly: !args.apply, fileMustExist: true, timeout: 10000 });
  try {
    const report = inspectDatabase(db, index, args.overwriteConflicts);
    const blocking = report.unmapped.length > 0 || (report.conflicts.length > 0 && !args.overwriteConflicts);
    const indexExists = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_knowledge_school_active'").get();
    const summary = {
      mode: args.apply ? 'apply' : 'dry-run',
      database: args.dbPath,
      registry: args.schoolMapPath,
      registrySha256: crypto.createHash('sha256').update(schoolMapBytes).digest('hex'),
      ...Object.fromEntries(Object.entries(report).filter(([key]) => key !== 'updates')),
      backup: null,
    };
    if (!args.apply || blocking) {
      console.log(JSON.stringify(summary, null, 2));
      return blocking ? 2 : 0;
    }
    if (report.plannedUpdates === 0 && indexExists) {
      console.log(JSON.stringify(summary, null, 2));
      return 0;
    }

    const backupPath = `${args.dbPath}.bak-school-${timestamp()}`;
    await db.backup(backupPath);
    const update = db.prepare('UPDATE memory SET metadata = ? WHERE id = ?');
    const createIndex = db.prepare(`
      CREATE INDEX IF NOT EXISTS idx_knowledge_school_active
      ON memory(project, json_extract(metadata, '$.school'), is_active)
      WHERE mem_type = 'reference'
    `);
    const apply = db.transaction(() => {
      for (const row of report.updates) update.run(JSON.stringify(row.metadata), row.id);
      createIndex.run();
    });
    apply();
    summary.backup = backupPath;
    console.log(JSON.stringify(summary, null, 2));
    return 0;
  } finally {
    db.close();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().then(code => { process.exitCode = code; }).catch(error => {
    console.error(`[migrate_source_schools] ${error.message}`);
    process.exitCode = 1;
  });
}

export { inspectDatabase, normalizedBook, registryIndex };
