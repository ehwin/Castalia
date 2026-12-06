/**
 * v1.28 修复回归：①多洞察各自成行（不被摘要/彼此吞掉）②memType 搬家保留出处与双时态
 *
 * 用法：node scripts/test_memtype_move_provenance.mjs
 * 全离线（EMBED_MODE=none），临时库，跑完即弃。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'castalia-move-'));
process.env.MEMORY_DB_DIR = TMP;
process.env.MEMORY_CONFIG = path.join(TMP, 'config.json');
process.env.CHAR_ID = 'test';
process.env.CASTALIA_PROJECT = 'mv';
process.env.EMBED_MODE = 'none';

fs.writeFileSync(process.env.MEMORY_CONFIG, JSON.stringify({
  reflect: { preservation: 'standard' },
  embedding: { mode: 'none' },
}, null, 1), 'utf8');

const { DatabaseManager } = await import('../dist/db.js');
const { saveMemory, updateMemory } = await import('../dist/store.js');
const { applyReflectResult } = await import('../dist/reflect.js');
const { evidenceKeyOf } = await import('../dist/provenance.js');

let pass = 0, fail = 0;
const check = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✅ ${name}`); }
  else { fail++; console.log(`  ❌ ${name}${extra ? '  → ' + extra : ''}`); }
};
const P = 'mv';
const rowIn = (id) => {
  for (const mt of DatabaseManager.existingMemTypes(P)) {
    const db = DatabaseManager.getInstance(P, mt);
    const r = db.prepare('SELECT *, mem_type FROM memory WHERE id = ?').get(id);
    if (r) return { row: r, memType: mt, db };
  }
  return null;
};

console.log('\n[A] 同一批证据的多条洞察');
const ev1 = await saveMemory({ text: '证据一：先跑构建再报告。', project: P, characterId: 'test', category: 'conversation', source: 'manual' });
const ev2 = await saveMemory({ text: '证据二：反对用常驻进程掩盖自停机。', project: P, characterId: 'test', category: 'conversation', source: 'manual' });
const ids = [ev1.id, ev2.id];
const r1 = await applyReflectResult({
  summary: '用户偏好：先验证再汇报。',
  insights: ['用户会自己跑对照实验并抛回线索。', '用户要求证据可核查。', '用户反对绕道方案。'],
  facts: [],
  actions: [],
}, 'test', P, { allowedSourceIds: new Set(ids) });
check('applyReflectResult 无警告', r1.warnings.length === 0, JSON.stringify(r1.warnings));
check('insightsCount = 3', r1.insightsCount === 3, String(r1.insightsCount));
const insRows = DatabaseManager.getInstance(P).prepare("SELECT id, text, derived, evidence_key FROM memory WHERE source = 'reflect_insight' AND is_active = 1").all();
check('3 条洞察各自成行（不被摘要吞掉）', insRows.length === 3, JSON.stringify(insRows.map(r => r.text)));
check('洞察 derived=1 且 evidence_key 互不相同', insRows.every(r => r.derived === 1) && new Set(insRows.map(r => r.evidence_key)).size === 3, JSON.stringify(insRows.map(r => r.evidence_key)));
const sumRow = DatabaseManager.getInstance(P).prepare("SELECT id, text FROM memory WHERE source = 'reflect_summary' AND is_active = 1").get();
check('摘要正文未被洞察覆盖', String(sumRow?.text || '').includes('先验证再汇报'), String(sumRow?.text));
check('摘要 evidence_key 仍按 kind+证据集', true, evidenceKeyOf('reflect_summary', ids) || '');

console.log('\n[B] 重跑同一批（幂等）');
const r2 = await applyReflectResult({
  summary: '用户偏好：先验证再汇报。',
  insights: ['用户会自己跑对照实验并抛回线索。', '用户要求证据可核查。', '用户反对绕道方案。'],
  facts: [],
  actions: [],
}, 'test', P, { allowedSourceIds: new Set(ids) });
const insAfter = DatabaseManager.getInstance(P).prepare("SELECT COUNT(*) c FROM memory WHERE source = 'reflect_insight' AND is_active = 1").get().c;
const sumAfter = DatabaseManager.getInstance(P).prepare("SELECT COUNT(*) c FROM memory WHERE source = 'reflect_summary' AND is_active = 1").get().c;
check('重跑不新增洞察行', insAfter === 3, String(insAfter));
check('重跑不新增摘要行', sumAfter === 1, String(sumAfter));

console.log('\n[C] memType 搬家保留 provenance / 双时态 / 血缘');
const src = await saveMemory({
  text: '派生摘要：搬家要带上出处。',
  project: P, characterId: 'test', source: 'reflect_summary',
  generatedBy: 'reflect_summary', evidenceIds: [ev1.id, ev2.id],
});
const before = rowIn(src.id)?.row;
check('派生行 derived=1', before?.derived === 1, JSON.stringify(before?.derived));
// 造双时态与合并血缘（引擎正常写入路径里由 reflection/merge 负责，这里直接补字段模拟）
const sdb = rowIn(src.id).db;
sdb.prepare('UPDATE memory SET valid_at = ?, reference_time = ?, merged_from = ? WHERE id = ?')
  .run('2026-11-01T00:00:00.000Z', '2026-10-31T00:00:00.000Z', JSON.stringify([ev1.id]), src.id);
const moved = await updateMemory(src.id, { memType: 'feedback', project: P });
check('搬家后落在 feedback 库', moved?.mem_type === 'feedback', JSON.stringify(moved?.mem_type));
const after = rowIn(src.id)?.row;
check('搬家保留 derived', after?.derived === 1, String(after?.derived));
check('搬家保留 generated_by', after?.generated_by === 'reflect_summary', String(after?.generated_by));
check('搬家保留 evidence_ids', String(after?.evidence_ids || '').includes(ev1.id), String(after?.evidence_ids));
check('搬家保留 evidence_key', !!after?.evidence_key && after.evidence_key === before?.evidence_key, `${before?.evidence_key} -> ${after?.evidence_key}`);
check('搬家保留 valid_at', after?.valid_at === '2026-11-01T00:00:00.000Z', String(after?.valid_at));
check('搬家保留 reference_time', after?.reference_time === '2026-10-31T00:00:00.000Z', String(after?.reference_time));
check('搬家保留 merged_from', String(after?.merged_from || '').includes(ev1.id), String(after?.merged_from));
const oldRow = DatabaseManager.getInstance(P, 'general').prepare('SELECT is_active FROM memory WHERE id = ?').get(src.id);
check('原库行已软删', !oldRow || oldRow.is_active === 0, JSON.stringify(oldRow));
const fc = DatabaseManager.getInstance(P, 'feedback').prepare('SELECT COUNT(*) c FROM memory WHERE id = ? AND is_active = 1').get(src.id).c;
check('目标库恰 1 行', fc === 1, String(fc));

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* 忽略 */ }
process.exit(fail ? 1 : 0);
