import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { currentDomainOf, domainOf, knowledgeDirsFor, loadDomains } from '../dist/domains.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'castalia-domains-'));
let pass = 0, fail = 0;
const check = (name, condition, detail = '') => {
  if (condition) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name}${detail ? `: ${detail}` : ''}`); }
};

try {
  const memoryRoot = path.join(tmp, 'instance-a');
  fs.mkdirSync(memoryRoot, { recursive: true });
  const configuredKnowledge = path.join(tmp, 'knowledge');
  fs.mkdirSync(configuredKnowledge);
  fs.writeFileSync(path.join(tmp, 'domains.json'), JSON.stringify({
    libDomain: { 'instance-a/custom': 'custom-domain' },
    projectPatterns: [{ pattern: 'team-*', domain: 'team' }],
    knowledgeDirs: { 'custom-domain': [configuredKnowledge, path.join(tmp, 'missing')] },
  }));

  const registry = loadDomains(memoryRoot);
  // 内置表只含结构性兜底规则，不含任何具体领域：未声明的库一律 unclassified
  check('built-ins stay domain-agnostic', domainOf(registry, 'instance-a', 'anything') === 'unclassified');
  check('configured exact mapping is applied', domainOf(registry, 'instance-a', 'custom') === 'custom-domain');
  check('prefix project pattern is applied', domainOf(registry, 'instance-a', 'team-alpha') === 'team');
  check('built-in patterns still classify bookkeeping projects',
    domainOf(registry, 'instance-a', '_backup-20260101') === 'unclassified'
      && domainOf(registry, 'instance-a', 'reflect') === 'unclassified');
  check('unknown project remains unclassified', domainOf(registry, 'instance-a', 'unknown') === 'unclassified');
  check('current project domain resolves from memory root', currentDomainOf(memoryRoot, 'custom') === 'custom-domain');
  check('knowledge directories filter missing paths',
    JSON.stringify(knowledgeDirsFor(memoryRoot, 'custom-domain')) === JSON.stringify([path.resolve(configuredKnowledge)]));
  check('unregistered domain falls back to <root>/../<domain> or empty',
    Array.isArray(knowledgeDirsFor(memoryRoot, 'no-such-domain')));
  check('malformed registry falls back without throwing', (() => {
    fs.writeFileSync(path.join(tmp, 'domains.json'), '{');
    return currentDomainOf(memoryRoot, 'custom') === 'unclassified';
  })());
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
