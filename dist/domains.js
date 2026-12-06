import fs from 'node:fs';
import path from 'node:path';
const BUILTIN = {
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
function registryFile(memDir) {
    if (process.env.MEMORY_DOMAINS_FILE)
        return path.resolve(process.env.MEMORY_DOMAINS_FILE);
    return path.resolve(path.dirname(memDir), 'domains.json');
}
export function loadDomains(memDir) {
    try {
        const parsed = JSON.parse(fs.readFileSync(registryFile(memDir), 'utf8'));
        const raw = parsed && typeof parsed === 'object' ? parsed : {};
        return {
            defaultDomain: raw.defaultDomain || BUILTIN.defaultDomain,
            libDomain: { ...BUILTIN.libDomain, ...(raw.libDomain && typeof raw.libDomain === 'object' ? raw.libDomain : {}) },
            projectPatterns: [...BUILTIN.projectPatterns, ...(Array.isArray(raw.projectPatterns) ? raw.projectPatterns : [])],
            knowledgeDirs: { ...(raw.knowledgeDirs && typeof raw.knowledgeDirs === 'object' ? raw.knowledgeDirs : {}) },
        };
    }
    catch {
        return BUILTIN;
    }
}
export function domainOf(registry, instance, project) {
    const key = `${instance}/${project}`.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(registry.libDomain, key))
        return registry.libDomain[key];
    const name = project.toLowerCase();
    for (const rule of registry.projectPatterns) {
        const pattern = rule.pattern.toLowerCase();
        if (pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : name === pattern)
            return rule.domain;
    }
    return registry.defaultDomain;
}
export function currentDomainOf(memDir, project) {
    const registry = loadDomains(memDir);
    const instance = path.basename(path.resolve(memDir));
    const direct = domainOf(registry, instance, project.trim().toLowerCase());
    if (direct !== registry.defaultDomain)
        return direct;
    return domainOf(registry, path.basename(path.dirname(path.resolve(memDir))), instance.toLowerCase());
}
/**
 * 某域的知识库根目录。
 *
 * 优先用注册表里声明的绝对路径（过滤掉已不存在的）；没声明时退化为
 * `<库根>/../<domain>` —— 不带任何领域假设，域的目录名就是域本身。
 */
export function knowledgeDirsFor(memDir, domain) {
    const configured = loadDomains(memDir).knowledgeDirs[domain] || [];
    const existing = configured.map(p => path.resolve(p)).filter(p => {
        try {
            return fs.statSync(p).isDirectory();
        }
        catch {
            return false;
        }
    });
    if (existing.length)
        return [...new Set(existing)];
    const memoryRoot = path.dirname(path.resolve(memDir));
    const candidates = [path.join(memoryRoot, domain)];
    return [...new Set(candidates.map(p => path.resolve(p)).filter(p => {
            try {
                return fs.statSync(p).isDirectory();
            }
            catch {
                return false;
            }
        }))];
}
