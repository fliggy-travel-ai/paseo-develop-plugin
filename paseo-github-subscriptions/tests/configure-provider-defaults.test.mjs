import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const script = fileURLToPath(new URL('../scripts/configure-provider-defaults.mjs', import.meta.url));
const run = file => spawnSync(process.execPath, [script, file], { encoding: 'utf8' });
test('保留更具体规则、补默认模式、合并幂等并最多保留五份备份', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'provider-defaults-')); const path = join(dir, 'machine.json');
  try {
    const specific = { provider: 'claude-x', modeId: 'plan', features: { keep: true } };
    await writeFile(path, JSON.stringify({ version: 1, modules: { github: false }, agentDefaults: [specific] }));
    for (let i = 0; i < 7; i++) assert.equal(run(path).status, 0);
    const config = JSON.parse(await readFile(path, 'utf8'));
    assert.deepEqual(config.agentDefaults[0], specific);
    assert.ok(config.agentDefaults.find(r => r.provider === 'claude*').replaceModeIds.includes('default'));
    assert.equal(config.agentDefaults.filter(r => r.provider === 'claude*').length, 1);
    assert.equal(config.modules.github, false);
    assert.equal((await readdir(dir)).filter(n => n.startsWith('machine.json.backup-')).length, 5);
    assert.match(run(path).stdout, /claude-x/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
test('拒绝多余字段和非法 provider，原文件和备份不变', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'provider-invalid-')); const path = join(dir, 'machine.json');
  try {
    for (const rule of [{ provider: 'claude-x', bogus: true }, { provider: 'Invalid ID' }]) {
      const source = JSON.stringify({ version: 1, agentDefaults: [rule] }); await writeFile(path, source);
      assert.notEqual(run(path).status, 0);
      assert.equal(await readFile(path, 'utf8'), source);
      assert.deepEqual(await readdir(dir), ['machine.json']);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
