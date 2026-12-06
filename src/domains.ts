import fs from 'node:fs';
import path from 'node:path';

/**
 * 域注册表 —— 按「域」划分记忆库，而不是按库名黑名单。
 *
 * 为什么不用名字黑名单：同一个实例下往往同时躺着几类互不相干的内容
 * （工程记录、角色日记、专题语料），用 `EXCLUDE_LIBS=xxx` 这种名单
 * 无论加多少名字都会漏，而且会把本该独立成库的域一起切掉。
 *
 * 现在是显式口径：每个「实例/项目」归属一个域，域决定它去哪、谁能读。
 *   <your-domain>  由部署方在 domains.json 里自行命名
 *   unclassified   未登记（默认不进沉淀，也不进知识检索，避免「没想清楚就流进来」）
 *
 * 注册表文件：<库根>/../domains.json（即 memory-banks/domains.json），
 * 可用 MEMORY_DOMAINS_FILE 覆盖。文件不存在时用内置默认表。
 *
 * 内置表刻意保持「与具体领域无关」：只含未登记的兜底规则。具体哪个库
 * 属于哪个域，属于部署信息，写在 domains.json 里，不进源码。
 *
 * domains.json 结构：
 * {
 *   "defaultDomain": "unclassified",
 *   "libDomain":      { "<instance>/<project>": "<domain>" },
 *   "projectPatterns":[{ "pattern": "team-*", "domain": "team" }],
 *   "knowledgeDirs":  { "<domain>": ["/abs/path/to/corpus"] }
 * }
 */

export type DomainRegistry = {
  defaultDomain: string;
  libDomain: Record<string, string>;
  projectPatterns: { pattern: string; domain: string }[];
  knowledgeDirs: Record<string, string[]>;
};

const BUILTIN: DomainRegistry = {
  defaultDomain: 'unclassified',
  libDomain: {},
  // 只放与具体领域无关的结构性规则
  projectPatterns: [
    { pattern: '_backup*', domain: 'unclassified' },
    { pattern: 'receipts', domain: 'unclassified' },
    { pattern: 'reflect', domain: 'unclassified' },
  ],
  knowledgeDirs: {},
};

function registryFile(memDir: string): string {
  if (process.env.MEMORY_DOMAINS_FILE) return path.resolve(process.env.MEMORY_DOMAINS_FILE);
  return path.resolve(path.dirname(memDir), 'domains.json');
}

export function loadDomains(memDir: string): DomainRegistry {
  try {
    const parsed = JSON.parse(fs.readFileSync(registryFile(memDir), 'utf8'));
    const raw = parsed && typeof parsed === 'object' ? parsed : {};
    return {
      defaultDomain: raw.defaultDomain || BUILTIN.defaultDomain,
      libDomain: { ...BUILTIN.libDomain, ...(raw.libDomain && typeof raw.libDomain === 'object' ? raw.libDomain : {}) },
      projectPatterns: [...BUILTIN.projectPatterns, ...(Array.isArray(raw.projectPatterns) ? raw.projectPatterns : [])],
      knowledgeDirs: { ...(raw.knowledgeDirs && typeof raw.knowledgeDirs === 'object' ? raw.knowledgeDirs : {}) },
    };
  } catch {
    return BUILTIN;
  }
}

export function domainOf(registry: DomainRegistry, instance: string, project: string): string {
  const key = `${instance}/${project}`.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(registry.libDomain, key)) return registry.libDomain[key];
  const name = project.toLowerCase();
  for (const rule of registry.projectPatterns) {
    const pattern = rule.pattern.toLowerCase();
    if (pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern) return rule.domain;
  }
  return registry.defaultDomain;
}

export function currentDomainOf(memDir: string, project: string): string {
  const registry = loadDomains(memDir);
  const instance = path.basename(path.resolve(memDir));
  const direct = domainOf(registry, instance, project.trim().toLowerCase());
  if (direct !== registry.defaultDomain) return direct;
  return domainOf(registry, path.basename(path.dirname(path.resolve(memDir))), instance.toLowerCase());
}

/**
 * 某域的知识库根目录。
 *
 * 优先用注册表里声明的绝对路径（过滤掉已不存在的）；没声明时退化为
 * `<库根>/../<domain>` —— 不带任何领域假设，域的目录名就是域本身。
 */
export function knowledgeDirsFor(memDir: string, domain: string): string[] {
  const configured = loadDomains(memDir).knowledgeDirs[domain] || [];
  const existing = configured.map(p => path.resolve(p)).filter(p => {
    try { return fs.statSync(p).isDirectory(); } catch { return false; }
  });
  if (existing.length) return [...new Set(existing)];
  const memoryRoot = path.dirname(path.resolve(memDir));
  const candidates = [path.join(memoryRoot, domain)];
  return [...new Set(candidates.map(p => path.resolve(p)).filter(p => {
    try { return fs.statSync(p).isDirectory(); } catch { return false; }
  }))];
}
