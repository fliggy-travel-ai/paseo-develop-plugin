#!/usr/bin/env node
import { readFile, mkdir, writeFile, rename, copyFile, chmod, readdir, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, basename } from 'node:path';
import { randomBytes } from 'node:crypto';

const file = process.argv[2] || join(homedir(), '.paseo', 'github-subscriptions', 'machine.json');
let raw;
let exists = true;
try { raw = JSON.parse(await readFile(file, 'utf8')); }
catch (e) { if (e.code !== 'ENOENT') throw e; exists = false; raw = { version: 1 }; }
if (!raw || Array.isArray(raw) || typeof raw !== 'object' || raw.version !== 1 || (raw.modules !== undefined && (!raw.modules || Array.isArray(raw.modules) || typeof raw.modules !== 'object')) || (raw.agentDefaults !== undefined && !Array.isArray(raw.agentDefaults))) throw new Error('machine.json 结构无效，未修改');
const plans = [
  { provider: 'codex*', enabled: true, apply: 'always', modeId: 'full-access', features: { service_tier: 'priority' }, removeFeatures: ['fast_mode'] },
  { provider: 'claude*', enabled: true, modeId: 'bypassPermissions', replaceModeIds: ['auto', 'default'] },
  { provider: 'opencode', enabled: true, features: { auto_accept: true } },
  { provider: 'glm-acp-agent', enabled: true, features: { auto_accept: true } },
  { provider: 'qoder', enabled: true, modeId: 'yolo', replaceModeIds: ['auto'], features: { auto_accept: true } },
];
const rules = raw.agentDefaults ?? [];
const pattern = /^[a-z0-9][a-z0-9._-]*\*?$/;
const allowed = new Set(['provider', 'apply', 'modeId', 'replaceModeIds', 'features', 'removeFeatures', 'enabled']);
const stringList = value => Array.isArray(value) && value.every(v => typeof v === 'string' && v.length > 0);
for (const rule of rules) {
  if (!rule || typeof rule !== 'object' || Array.isArray(rule) || Object.keys(rule).some(k => !allowed.has(k))) throw new Error('agentDefaults 规则字段无效，未修改');
  const providers = Array.isArray(rule.provider) ? rule.provider : [rule.provider];
  if (!providers.length || !providers.every(p => typeof p === 'string' && pattern.test(p)) ||
      (rule.apply !== undefined && !['missing', 'always'].includes(rule.apply)) ||
      (rule.modeId !== undefined && (typeof rule.modeId !== 'string' || !rule.modeId.length)) ||
      (rule.enabled !== undefined && typeof rule.enabled !== 'boolean') ||
      (rule.replaceModeIds !== undefined && !stringList(rule.replaceModeIds)) ||
      (rule.removeFeatures !== undefined && !stringList(rule.removeFeatures)) ||
      (rule.features !== undefined && (!rule.features || typeof rule.features !== 'object' || Array.isArray(rule.features) || Object.entries(rule.features).some(([k, v]) => !k.length || !(['string', 'number', 'boolean'].includes(typeof v) || v === null) || (typeof v === 'number' && !Number.isFinite(v))))))
    throw new Error('agentDefaults 规则无效，未修改');
}
for (const plan of plans) {
  const covers = p => p === plan.provider;
  if (plan.provider.endsWith('*')) {
    const prefix = plan.provider.slice(0, -1);
    const specific = rules.flatMap(rule => Array.isArray(rule.provider) ? rule.provider : [rule.provider]).filter(p => p !== plan.provider && p.startsWith(prefix));
    if (specific.length) console.log(`保留更具体规则：${[...new Set(specific)].join('、')}；请检查其与 ${plan.provider} 的执行顺序。`);
  }
  let hasCanonical = false;
  for (let i = 0; i < rules.length; i++) {
    const original = rules[i];
    const providers = Array.isArray(original.provider) ? original.provider : [original.provider];
    const matched = providers.filter(covers);
    if (!matched.length) continue;
    if (matched.includes(plan.provider)) {
      if (hasCanonical) throw new Error(`规则 ${plan.provider} 重复，请先处理，未修改`);
      hasCanonical = true;
    }
    const other = providers.filter(p => !covers(p));
    if (other.length) {
      rules[i] = { ...original, provider: other.length === 1 ? other[0] : other };
      rules.splice(++i, 0, { ...original, provider: matched.length === 1 ? matched[0] : matched });
    }
    const target = rules[i];
    const previous = { ...target };
    Object.assign(target, plan, { provider: previous.provider, enabled: true });
    if (plan.features) target.features = { ...(previous.features ?? {}), ...plan.features };
    if (plan.removeFeatures) target.removeFeatures = [...new Set([...(previous.removeFeatures ?? []), ...plan.removeFeatures])];
    if (plan.replaceModeIds) target.replaceModeIds = [...new Set([...(previous.replaceModeIds ?? []), ...plan.replaceModeIds])];
  }
  if (!hasCanonical) rules.push({ ...plan });
}
raw.modules = { ...raw.modules, 'providers.defaults': true };
raw.agentDefaults = rules;
await mkdir(dirname(file), { recursive: true, mode: 0o700 });
if (exists) { const backup = `${file}.backup-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`; await copyFile(file, backup, 1); await chmod(backup, 0o600); console.log(`备份：${backup}`); }
const temp = `${file}.${randomBytes(8).toString('hex')}.tmp`;
try { await writeFile(temp, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600, flag: 'wx' }); await rename(temp, file); await chmod(file, 0o600); } catch (e) { await unlink(temp).catch(() => {}); throw e; }
const backupPrefix = `${basename(file)}.backup-`;
const backups = (await readdir(dirname(file))).filter(name => name.startsWith(backupPrefix) && /^\d{4}-\d{2}-\d{2}T[0-9-]+Z-[0-9a-f]{6}$/.test(name.slice(backupPrefix.length))).sort().reverse();
for (const old of backups.slice(5)) await unlink(join(dirname(file), old));
console.log(`已更新 ${file}；重载 github-subscriptions 插件后生效。`);
