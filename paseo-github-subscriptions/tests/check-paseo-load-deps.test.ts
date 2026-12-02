import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const script = join(process.cwd(), 'scripts', 'check-paseo-load.mjs');
function pluginDir(installed: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'check-paseo-deps-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { '@getpaseo/plugin': '0.18.2', '@getpaseo/client': '0.18.2', 'zod': '3.0.0' } }));
  for (const [name, version] of Object.entries(installed)) {
    mkdirSync(join(dir, 'node_modules', name), { recursive: true });
    writeFileSync(join(dir, 'node_modules', name, 'package.json'), JSON.stringify({ name, version }));
  }
  return dir;
}
const run = (dir: string) => spawnSync(process.execPath, [script, '--plugin', dir, '--app', join(dir, 'no-paseo.app')], { encoding: 'utf8' });

test('依赖没有安装时，真实构建检查直接报错并写明修法', () => {
  const dir = pluginDir({});
  try {
    const result = run(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /依赖没有装好：@getpaseo\/plugin 没有安装；@getpaseo\/client 没有安装/);
    assert.match(result.stderr, /npm ci --ignore-scripts/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('安装的版本和声明不一致时报错', () => {
  const dir = pluginDir({ '@getpaseo/plugin': '0.18.2', '@getpaseo/client': '0.17.1' });
  try {
    const result = run(dir);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /@getpaseo\/client 安装的是 0\.17\.1，声明的是 0\.18\.2/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('依赖齐全时继续往下执行（没有 Paseo 时跳过）', () => {
  const dir = pluginDir({ '@getpaseo/plugin': '0.18.2', '@getpaseo/client': '0.18.2' });
  try {
    const result = run(dir);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /跳过：没有找到 Paseo/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
