import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkTemporaryCheckout } from '../scripts/deploy-checkout.ts';

test('试运行列出插件托管会话并提示直接重载', t => {
  const temp = mkdtempSync(join(tmpdir(), 'deploy-preview-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const cli = join(temp, 'paseo');
  writeFileSync(cli, '#!/bin/sh\n[ "$1 $2" = "agent ls" ] || exit 1\n'
    + 'printf \'%s\\n\' \'[{"id":"test-agent","provider":"antigravity-fixture","status":"running"}]\'\n', { mode: 0o700 });
  const preview = (paseo: string) => spawnSync(process.execPath, ['--experimental-strip-types', 'scripts/deploy.ts', '--role', 'provider',
    '--ref', 'HEAD', '--paseo', paseo, '--target', join(temp, 'unused'), '--dry-run'], { encoding: 'utf8' });
  const running = preview(cli);
  assert.equal(running.status, 0);
  assert.match(running.stdout, /test-agent/);
  assert.match(running.stdout, /加 --reload 直接重载/);

  const unavailable = preview(join(temp, 'missing-cli'));
  assert.equal(unavailable.status, 0);
  assert.match(unavailable.stderr, /试运行未能读取候选会话/);
  assert.doesNotMatch(unavailable.stdout, /候选会话（现在在运行）：无/);
});

test('临时检出检查识别真实路径和子目录，只打印匹配项的清理命令', t => {
  const temp = mkdtempSync(join(tmpdir(), 'deploy-checkout-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const repo = join(temp, 'repo');
  const alias = join(temp, 'alias');
  mkdirSync(join(repo, 'plugin'), { recursive: true });
  symlinkSync(repo, alias, 'dir');
  const calls: string[] = [];
  const warn = t.mock.method(console, 'warn', () => {});
  checkTemporaryCheckout(repo, { paseo: 'paseo', host: 'fixture-host' }, args => {
    calls.push(args.join(' '));
    return JSON.stringify(args[0] === 'project' ? [
      { path: alias, projectId: 'cleanup-project', name: 'preview' },
      { path: `${repo}-other`, projectId: 'keep-project', name: 'keep' },
    ] : [
      { cwd: join(alias, 'plugin'), workspaceId: "cleanup'workspace", project: 'preview' },
      { cwd: `${repo}-other`, workspaceId: 'keep-workspace', project: 'keep' },
    ]);
  });
  assert.deepEqual(calls, ['project ls --json', 'workspace ls --background --json']);
  const messages = warn.mock.calls.map(call => String(call.arguments[0]));
  assert.equal(messages.length, 3);
  assert.match(messages[0]!, /PASEO_DEPLOY_HOST/);
  assert.match(messages[1]!, /'workspace' 'archive' 'cleanup'\\''workspace' --host "\$PASEO_DEPLOY_HOST"/);
  assert.match(messages[2]!, /'project' 'delete' 'cleanup-project'/);
  assert.doesNotMatch(messages.join('\n'), /fixture-host/);
});

test('同名项目还有目录外工作区时保留人工核对提示', t => {
  const temp = mkdtempSync(join(tmpdir(), 'deploy-project-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const warn = t.mock.method(console, 'warn', () => {});
  checkTemporaryCheckout(temp, { paseo: 'paseo', host: null }, args => JSON.stringify(args[0] === 'project'
    ? [{ path: temp, projectId: 'project', name: 'duplicate' }]
    : [{ cwd: `${temp}-other`, workspaceId: 'keep-workspace', project: 'duplicate' }]));
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0]!.arguments[0]), /请在 Paseo 核对项目归属/);
});
