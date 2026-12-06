import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ENTRY = path.resolve(process.env.CASTALIA_TEST_ENTRY || path.join(HERE, '..', 'dist', 'index.js'));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'castalia-domain-mcp-'));
fs.writeFileSync(path.join(TMP, 'config.json'), JSON.stringify({ embedding: { mode: 'none' } }));
const expectFederation = process.env.CASTALIA_TEST_FEDERATION === '1';
const corpusDir = path.join(TMP, 'corpus');
const corpusDomain = 'research';
if (expectFederation) {
  const dbPath = path.join(corpusDir, 'corpus', 'reference', 'memory.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new Database(dbPath);
  db.exec('CREATE TABLE memory (id TEXT, text TEXT, project TEXT, metadata TEXT, is_active INTEGER, created_at TEXT, status TEXT)');
  db.prepare('INSERT INTO memory VALUES (?,?,?,?,?,?,?)').run('school-a-1', 'school-filter-marker-9342', 'corpus', JSON.stringify({ school: 'school-a' }), 1, '2026-11-18T00:00:00Z', null);
  db.prepare('INSERT INTO memory VALUES (?,?,?,?,?,?,?)').run('school-b-1', 'school-filter-marker-9342', 'corpus', JSON.stringify({ school: 'school-b' }), 1, '2026-11-18T00:01:00Z', null);
  db.close();
}

const child = spawn(process.execPath, [ENTRY], {
  env: {
    ...process.env,
    MEMORY_DB_DIR: TMP,
    MEMORY_CONFIG: path.join(TMP, 'config.json'),
    CHAR_ID: 'domain-test', CASTALIA_PROJECT: 'default', EMBED_MODE: 'none', MCP_TOOLS: 'all',
    ...(expectFederation ? { FEDERATION_MEMBERS: JSON.stringify([{ id: 'corpus', transport: 'local-dir', target: corpusDir }]) } : {}),
  },
  stdio: ['pipe', 'pipe', 'pipe'],
});

let buffer = '';
let nextId = 1;
const waiters = new Map();
const stderr = [];
child.stdout.setEncoding('utf8');
child.stdout.on('data', chunk => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (msg.id !== undefined && waiters.has(msg.id)) {
      const { resolve, reject } = waiters.get(msg.id);
      waiters.delete(msg.id);
      msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
    }
  }
});
child.stderr.setEncoding('utf8');
child.stderr.on('data', chunk => stderr.push(chunk));

const rpc = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++;
  waiters.set(id, { resolve, reject });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  setTimeout(() => {
    if (waiters.has(id)) { waiters.delete(id); reject(new Error(`timeout: ${method}`)); }
  }, 20000);
});
const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
const callTool = async (name, args) => {
  const response = await rpc('tools/call', { name, arguments: args });
  const body = (response?.content || []).map(item => item.text).join('');
  return JSON.parse(body);
};

let pass = 0, fail = 0;
const check = (name, condition, detail = '') => {
  if (condition) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name}${detail ? `: ${detail}` : ''}`); }
};

try {
  await rpc('initialize', {
    protocolVersion: '2024-11-05', capabilities: {},
    clientInfo: { name: 'memory-domain-test', version: '1.0' },
  });
  notify('notifications/initialized', {});
  const phrase = 'cross-project-marker-7821';
  for (const project of ['alpha', 'beta']) {
    await callTool('memory_save', { text: `跨项目检索回归 ${phrase}`, category: 'knowledge', project });
  }
  const search = await callTool('memory_search', { query: phrase, projects: ['alpha', 'beta'], topK: 5 });
  const domains = new Map((search.results || []).map(row => [row.project, row.memoryDomain]));
  check('cross-project memory search returns both projects',
    domains.has('alpha') && domains.has('beta'), JSON.stringify(search.results));

  const first = (search.results || []).find(row => row.project === 'alpha');
  if (first) {
    const got = await callTool('memory_get', { id: first.id, project: 'alpha' });
    check('memory_get preserves project provenance',
      got.result?.project === 'alpha', JSON.stringify(got.result));
  } else {
    check('memory_get preserves project provenance', false, 'alpha result was not returned');
  }

  if (expectFederation) {
    const broad = await callTool('memory_search_all', { query: 'school-filter-marker-9342', members: ['corpus'] });
    check('federation returns both tagged schools without a school filter',
      broad.results?.length === 2, JSON.stringify(broad.results));
    const scoped = await callTool('memory_search_all', { query: 'school-filter-marker-9342', members: ['corpus'], school: 'school-a' });
    check('federation school filter returns only matching tagged sources',
      scoped.results?.length === 1 && scoped.results[0].id === 'school-a-1' && scoped.results[0].school === 'school-a', JSON.stringify(scoped.results));
  }
} catch (error) {
  fail++;
  console.log(`FAIL MCP setup or call: ${error.message}`);
  console.log(stderr.join('').split('\n').slice(-12).join('\n'));
} finally {
  child.kill();
  await new Promise(resolve => child.once('exit', resolve));
  fs.rmSync(TMP, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
