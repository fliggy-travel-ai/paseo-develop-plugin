import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_KEEP_BACKUPS, parseDeployArgs, assertRoleChange, roleFileContent, readRoleFile, providersHostedBy, prunePreviousBackups, runningTurns, pluginIdFor } from '../scripts/deploy-lib.ts';

test('参数：角色和提交必填，目录按角色默认', () => {
  assert.deepEqual(parseDeployArgs(['--role', 'provider', '--ref', 'v1.2.0'], '/Users/me'), {
    role: 'provider', changeRole: false, ref: 'v1.2.0', target: '/Users/me/.paseo/local-plugins/dev-automation-providers', reload: false, install: false, dryRun: false, host: null, paseo: 'paseo', keepBackups: DEFAULT_KEEP_BACKUPS,
  });
  const parsed = parseDeployArgs(['--role', 'main', '--ref', 'abc123', '--target', '/tmp/x', '--reload', '--host', 'h:1', '--paseo', '/bin/paseo', '--dry-run'], '/Users/me');
  assert.equal(parsed.target, '/tmp/x'); assert.equal(parsed.reload, true); assert.equal(parsed.host, 'h:1'); assert.equal(parsed.dryRun, true); assert.equal(parsed.paseo, '/bin/paseo');
  assert.equal(parseDeployArgs(['--role', 'main', '--ref', 'x'], '/Users/me').target, '/Users/me/.paseo/local-plugins/github-subscriptions');
  assert.throws(() => parseDeployArgs(['--ref', 'x'], '/h'), /--role/);
  assert.throws(() => parseDeployArgs(['--role', 'other', '--ref', 'x'], '/h'), /--role/);
  assert.throws(() => parseDeployArgs(['--role', 'main'], '/h'), /--ref/);
  assert.throws(() => parseDeployArgs(['--role', 'main', '--ref', 'x', '--bogus'], '/h'), /未知参数/);
});

test('角色文件可以写入和读回，读不到时按兼容模式', () => {
  for (const role of ['main', 'provider'] as const) assert.equal(readRoleFile(roleFileContent(role)), role);
  assert.match(roleFileContent('provider'), /export const INSTANCE_ROLE: 'main' \| 'provider' \| null = 'provider';/);
  assert.equal(readRoleFile("export const INSTANCE_ROLE: 'main' | 'provider' | null = null;"), null);
  assert.equal(readRoleFile(null), null);
  assert.throws(() => readRoleFile('invalid'), /无法识别/);
});

test('各角色托管的 Provider：兼容模式托管云端会话，main 不托管', () => {
  assert.deepEqual(providersHostedBy(null), ['cloud-session', 'antigravity-*']);
  assert.deepEqual(providersHostedBy('main'), []);
  assert.deepEqual(providersHostedBy('provider'), ['cloud-session', 'antigravity-*']);
  assert.equal(pluginIdFor('main'), 'github-subscriptions');
  assert.equal(pluginIdFor('provider'), 'dev-automation-providers');
});

test('只统计这些 Provider 的运行中会话', () => {
  const agents = [
    { id: '1', name: 'a', provider: 'cloud-session/default', status: 'running' },
    { id: '2', name: 'b', provider: 'cloud-session', status: 'idle' },
    { id: '3', name: 'c', provider: 'antigravity-cy517/gemini', status: 'running' },
    { id: '4', name: 'd', provider: 'claude/opus', status: 'running' },
  ];
  assert.deepEqual(runningTurns(agents, ['cloud-session', 'antigravity-*']).map(agent => agent.id), ['1', '3']);
  assert.deepEqual(runningTurns(agents, []), []);
});

test('兼容模式与角色变更保护', () => {
  const opts = parseDeployArgs(['--role', 'compat', '--ref', 'x'], '/Users/me');
  assert.equal(opts.target, '/Users/me/.paseo/local-plugins/github-subscriptions');
  assert.equal(readRoleFile(roleFileContent('compat')), null);
  assert.deepEqual(providersHostedBy('compat'), providersHostedBy(null));
  assert.throws(() => assertRoleChange(null, 'main', false), /--change-role/);
  assert.throws(() => assertRoleChange('provider', 'compat', false), /--change-role/);
  assert.doesNotThrow(() => assertRoleChange(null, 'compat', false));
  assert.doesNotThrow(() => assertRoleChange(null, 'main', true));
  assert.equal(parseDeployArgs(['--role', 'main', '--ref', 'x', '--change-role'], '/h').changeRole, true);
});

test('部署命令在准备文件前阻止意外切换兼容角色', async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const target = await mkdtemp(join(tmpdir(), 'deployment-role-'));
  try {
    await mkdir(join(target, 'shared')); await writeFile(join(target, 'shared', 'instance.ts'), roleFileContent('compat'));
    const call = (role: string, change = false) => spawnSync(process.execPath, ['--experimental-strip-types', 'scripts/deploy.ts', '--role', role, '--ref', 'HEAD', '--target', target, '--dry-run', ...(change ? ['--change-role'] : [])], { cwd: process.cwd(), encoding: 'utf8' });
    const blocked = call('main'); assert.equal(blocked.status, 1); assert.match(blocked.stderr, /--change-role/);
    assert.equal(call('compat').status, 0); assert.equal(call('main', true).status, 0);
  } finally { await rm(target, { recursive: true, force: true }); }
});

test('参数：保留备份数量默认 3，可用命令行或环境变量覆盖', () => {
  assert.equal(DEFAULT_KEEP_BACKUPS, 3);
  assert.equal(parseDeployArgs(['--role', 'main', '--ref', 'x'], '/h', { PASEO_DEPLOY_KEEP_BACKUPS: '5' }).keepBackups, 5);
  assert.equal(parseDeployArgs(['--role', 'main', '--ref', 'x', '--keep-backups', '2'], '/h', { PASEO_DEPLOY_KEEP_BACKUPS: '5' }).keepBackups, 2);
  assert.equal(parseDeployArgs(['--role', 'main', '--ref', 'x', '--keep-backups', '0'], '/h').keepBackups, 0);
  assert.throws(() => parseDeployArgs(['--role', 'main', '--ref', 'x', '--keep-backups', '-1'], '/h'), /非负整数/);
  assert.throws(() => parseDeployArgs(['--role', 'main', '--ref', 'x', '--keep-backups', '1.5'], '/h'), /非负整数/);
  assert.throws(() => parseDeployArgs(['--role', 'main', '--ref', 'x'], '/h', { PASEO_DEPLOY_KEEP_BACKUPS: 'abc' }), /非负整数/);
});

test('清理旧备份：两种命名格式混排时按修改时间保留最新的 3 份', async () => {
  const { existsSync } = await import('node:fs');
  const { mkdtemp, mkdir, rm, utimes } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'deploy-prune-mixed-'));
  try {
    const target = join(root, 'github-subscriptions');
    await mkdir(target);
    // 故意让字典序较大的无连字符旧目录拥有更早的 mtime，验证排序只看修改时间而不是目录名
    const fixtures = [
      { name: 'github-subscriptions.prev-2026-11-30T12-00-00-000Z', sec: 500, keep: true },
      { name: 'github-subscriptions.prev-20261110T004101', sec: 400, keep: true },
      { name: 'github-subscriptions.prev-2026-11-28T00-00-00-000Z', sec: 300, keep: true },
      { name: 'github-subscriptions.prev-20261129T000000', sec: 200, keep: false },
      { name: 'github-subscriptions.prev-2026-11-01T00-00-00-000Z', sec: 100, keep: false },
    ];
    for (const item of fixtures) {
      const dir = join(root, item.name);
      await mkdir(dir);
      await utimes(dir, item.sec, item.sec);
    }
    const result = prunePreviousBackups(`${target}/`, DEFAULT_KEEP_BACKUPS);
    assert.deepEqual(result.warnings, []);
    assert.equal(result.kept.length, 3);
    assert.equal(result.removed.length, 2);
    for (const item of fixtures) assert.equal(existsSync(join(root, item.name)), item.keep, item.name);
    assert.equal(existsSync(target), true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('清理旧备份：少于 3 份时不删，当前目录及不相关目录和文件不受影响', async () => {
  const { existsSync } = await import('node:fs');
  const { mkdtemp, mkdir, rm, symlink, utimes, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'deploy-prune-safe-'));
  try {
    const target = join(root, 'github-subscriptions');
    await mkdir(target);
    const prevNew = join(root, 'github-subscriptions.prev-2026-11-30T01-00-00-000Z');
    const prevOld = join(root, 'github-subscriptions.prev-20261110T004101');
    const staging = join(root, 'github-subscriptions.staging-123');
    const otherBackup = join(root, 'other-plugin.prev-2026-01-01T00-00-00-000Z');
    const matchingFile = join(root, 'github-subscriptions.prev-note.txt');
    const matchingLink = join(root, 'github-subscriptions.prev-link');
    await mkdir(prevNew); await utimes(prevNew, 200, 200);
    await mkdir(prevOld); await utimes(prevOld, 100, 100);
    await mkdir(staging);
    await mkdir(otherBackup);
    await writeFile(matchingFile, 'keep');
    await symlink(otherBackup, matchingLink);

    const underLimit = prunePreviousBackups(target, 3);
    assert.deepEqual(underLimit.warnings, []);
    assert.equal(underLimit.removed.length, 0);
    assert.equal(existsSync(prevNew), true);
    assert.equal(existsSync(prevOld), true);

    const keepOne = prunePreviousBackups(target, 1);
    assert.deepEqual(keepOne.warnings, []);
    assert.deepEqual(keepOne.kept, [prevNew]);
    assert.deepEqual(keepOne.removed, [prevOld]);
    assert.equal(existsSync(prevNew), true);
    assert.equal(existsSync(prevOld), false);
    assert.equal(existsSync(target), true);
    assert.equal(existsSync(staging), true);
    assert.equal(existsSync(otherBackup), true);
    assert.equal(existsSync(matchingFile), true);
    assert.equal(existsSync(matchingLink), true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('清理旧备份：删除失败只记警告，不抛异常，且 N=0 时清空匹配备份', async () => {
  const { existsSync, rmSync } = await import('node:fs');
  const { mkdtemp, mkdir, rm, utimes } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = await mkdtemp(join(tmpdir(), 'deploy-prune-warn-'));
  try {
    const target = join(root, 'github-subscriptions');
    await mkdir(target);
    const keepDir = join(root, 'github-subscriptions.prev-2026-11-30T03-00-00-000Z');
    const failDir = join(root, 'github-subscriptions.prev-2026-11-30T02-00-00-000Z');
    const deleteDir = join(root, 'github-subscriptions.prev-2026-11-30T01-00-00-000Z');
    await mkdir(keepDir); await utimes(keepDir, 300, 300);
    await mkdir(failDir); await utimes(failDir, 200, 200);
    await mkdir(deleteDir); await utimes(deleteDir, 100, 100);

    const result = prunePreviousBackups(target, 1, {
      remove(path) {
        if (path === failDir) throw new Error('EACCES: permission denied');
        rmSync(path, { recursive: true, force: true });
      },
    });
    assert.deepEqual(result.kept, [keepDir]);
    assert.deepEqual(result.removed, [deleteDir]);
    assert.equal(result.warnings.length, 1);
    assert.match(result.warnings[0]!, /permission denied/);
    assert.equal(existsSync(keepDir), true);
    assert.equal(existsSync(failDir), true);
    assert.equal(existsSync(deleteDir), false);

    const clearAll = prunePreviousBackups(target, 0);
    assert.deepEqual(clearAll.warnings, []);
    assert.equal(clearAll.kept.length, 0);
    assert.equal(clearAll.removed.length, 2);
    assert.equal(existsSync(keepDir), false);
    assert.equal(existsSync(failDir), false);
    assert.equal(existsSync(target), true);
  } finally { await rm(root, { recursive: true, force: true }); }
});
