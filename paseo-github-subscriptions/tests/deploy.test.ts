import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_KEEP_BACKUPS, RESUME_PROMPT, classifySendError, classifySendOutput, describeAttempts, postActivationSteps, providerReady, recheckBeforeReload, resumeInterruptedAgents, splitAfterReload, type ProviderRow, type ResumePort, type SendAttempt, parseDeployArgs, assertRoleChange, roleFileContent, readRoleFile, providersHostedBy, prunePreviousBackups, runningTurns, pluginIdFor } from '../scripts/deploy-lib.ts';

test('参数：角色和提交必填，目录按角色默认', () => {
  assert.deepEqual(parseDeployArgs(['--role', 'provider', '--ref', 'v1.2.0'], '/Users/me'), {
    role: 'provider', changeRole: false, ref: 'v1.2.0', target: '/Users/me/.paseo/local-plugins/dev-automation-providers', reload: false, install: false, dryRun: false, host: null, paseo: 'paseo', keepBackups: DEFAULT_KEEP_BACKUPS, resumeInterrupted: false,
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

test('参数：--resume-interrupted 要和 --reload 或 --dry-run 一起用', () => {
  assert.equal(parseDeployArgs(['--role', 'provider', '--ref', 'x', '--reload', '--resume-interrupted'], '/h').resumeInterrupted, true);
  assert.equal(parseDeployArgs(['--role', 'provider', '--ref', 'x', '--dry-run', '--resume-interrupted'], '/h').resumeInterrupted, true);
  assert.throws(() => parseDeployArgs(['--role', 'provider', '--ref', 'x', '--resume-interrupted'], '/h'), /--reload/);
});

const row = (id: string, status: string, provider = 'cloud-session/default') => ({ id, name: `会话${id}`, provider, status });

test('重载后的读回：不在运行的算被打断，仍在运行和读不到的分开', () => {
  const recorded = [row('a', 'running'), row('b', 'running'), row('c', 'running'), row('d', 'running')];
  const split = splitAfterReload(recorded, [row('a', 'idle'), row('b', 'error'), row('c', 'running'), row('x', 'idle')]);
  assert.deepEqual(split.interrupted.map(agent => agent.id), ['a', 'b']);
  assert.deepEqual(split.stillRunning.map(agent => agent.id), ['c']);
  assert.deepEqual(split.missing.map(agent => agent.id), ['d']);
});

test('发送输出：Paseo 真实输出（空闲和运行中各一次，--behavior queue）算已发送', () => {
  // 2026-12-01 在 Mac mini 上给临时会话真实发送所得，只替换了 ID。
  const idle = { agentId: 'probe-1', status: 'queued', activeTurnBehavior: 'queue', message: 'The agent is idle, so your message starts a turn now.' };
  const busy = { agentId: 'probe-1', status: 'queued', activeTurnBehavior: 'queue', message: 'Queued, not delivered yet. The agent is working and reads your message when its current turn ends.' };
  assert.equal(classifySendOutput('probe-1', JSON.stringify(idle, null, 2)), 'sent');
  assert.equal(classifySendOutput('probe-1', JSON.stringify(busy, null, 2)), 'sent');
});

test('发送输出：只有成功返回且会话 ID 一致才算已发送', () => {
  assert.equal(classifySendOutput('a1', JSON.stringify({ agentId: 'a1', status: 'sent', message: 'ok' })), 'sent');
  assert.equal(classifySendOutput('a1', JSON.stringify({ agentId: 'a1', status: 'queued' })), 'sent');
  assert.equal(classifySendOutput('a1', JSON.stringify({ agentId: 'b2', status: 'sent' })), 'unknown');
  assert.equal(classifySendOutput('a1', JSON.stringify({ agentId: 'a1', status: 'failed' })), 'unknown');
  assert.equal(classifySendOutput('a1', 'not json'), 'unknown');
  assert.equal(classifySendOutput('a1', null), 'unknown');
});

test('发送报错：连不上守护进程和守护进程回复不接收算确定没送达', () => {
  // 2026-12-02 在 Mac mini 上真实运行所得：给不存在的会话发送，以及连不上的守护进程地址。
  const missingAgent = JSON.stringify({ error: { code: 'SEND_FAILED', message: 'Failed to send message: Agent not found: 00000000-0000-4000-8000-000000000000' } }, null, 2);
  const unreachable = JSON.stringify({ error: { code: 'DAEMON_UNREACHABLE', message: 'Cannot connect to daemon at 127.0.0.1:9: Connection timed out', details: 'Check the selected endpoint and credentials.' } }, null, 2);
  assert.equal(classifySendError(missingAgent).result, 'not-sent');
  assert.equal(classifySendError(unreachable).result, 'not-sent');
  assert.match(classifySendError(unreachable).reason!, /^DAEMON_UNREACHABLE：Cannot connect/);
  const send = (message: string, code = 'SEND_FAILED') => classifySendError(JSON.stringify({ error: { code, message } })).result;
  assert.equal(send('Failed to send message: Timed out waiting for connection to send message'), 'not-sent');
  assert.equal(send('Failed to send message: Provider unavailable requestType=send_agent_message_request code=x', 'x'), 'not-sent');
});

test('发送报错：请求发出后超时、断开、回复读不懂和报错读不懂算结果未知', () => {
  const send = (message: string, code = 'SEND_FAILED') => classifySendError(JSON.stringify({ error: { code, message } })).result;
  assert.equal(send('Failed to send message: Timeout waiting for message (15000ms)'), 'unknown');
  assert.equal(send('Failed to send message: Transport closed'), 'unknown');
  assert.equal(send('Failed to send message: Daemon client closed'), 'unknown');
  assert.equal(send('Failed to send message: WebSocket closed while draining'), 'unknown');
  assert.equal(send('Failed to send message: Response validation failed for send_agent_message_response'), 'unknown');
  assert.equal(send('something', 'NEW_CODE'), 'unknown');
  assert.equal(classifySendError('Segmentation fault').result, 'unknown');
  assert.equal(classifySendError('').result, 'unknown');
  assert.equal(classifySendError(undefined).result, 'unknown');
});

function fakePort(snapshots: ((sent: string[]) => ReturnType<typeof row>[])[], sendResult: (id: string, count: number) => SendAttempt['result'] | Error, providers: (reads: number) => ProviderRow[] = () => [{ provider: 'cloud-session', status: 'available' }]) {
  const sent: string[] = []; const prompts: string[] = []; let reads = 0; let providerReads = 0;
  const port: ResumePort = {
    listAgents: async () => snapshots[Math.min(reads++, snapshots.length - 1)]!(sent),
    listProviders: async () => providers(providerReads++),
    send: async (id, prompt) => {
      sent.push(id); prompts.push(prompt);
      const result = sendResult(id, sent.filter(item => item === id).length);
      if (result instanceof Error) throw result;
      return { result, ...(result === 'sent' ? {} : { reason: result === 'not-sent' ? 'SEND_FAILED：Agent not ready' : 'SEND_FAILED：Transport closed' }) };
    },
    sleep: async () => {},
  };
  return { port, sent, prompts, providerReads: () => providerReads };
}
const timing = { settleMs: 4, readyMs: 4, confirmMs: 4, pollMs: 1 };

test('重载后继续：被打断的各发一次，读回运行算已恢复', async () => {
  const recorded = [row('a', 'running'), row('b', 'running')];
  const { port, sent, prompts } = fakePort([
    () => [row('a', 'idle'), row('b', 'error')],
    done => [row('a', done.includes('a') ? 'running' : 'idle'), row('b', done.includes('b') ? 'running' : 'error')],
  ], () => 'sent');
  const results = await resumeInterruptedAgents(recorded, port, timing);
  assert.deepEqual(results.map(result => [result.agent.id, result.outcome]), [['a', 'resumed'], ['b', 'resumed']]);
  assert.deepEqual(results.map(result => describeAttempts(result.attempts)), ['第 1 次已发送', '第 1 次已发送']);
  assert.deepEqual(sent, ['a', 'b']);
  assert.deepEqual(prompts, [RESUME_PROMPT, RESUME_PROMPT]);
  assert.equal(RESUME_PROMPT, '插件重载打断了上一轮，请从中断处继续。');
});

test('重载后继续：结果未知不重发，仍在运行和读不到的不发', async () => {
  const recorded = [row('a', 'running'), row('b', 'running'), row('c', 'running'), row('d', 'running'), row('e', 'running')];
  const { port, sent } = fakePort([() => [row('a', 'idle'), row('b', 'idle'), row('c', 'running'), row('e', 'idle')]],
    id => id === 'a' ? 'unknown' : id === 'e' ? new Error('连接断开') : 'sent');
  const results = await resumeInterruptedAgents(recorded, port, timing);
  assert.deepEqual(results.map(result => [result.agent.id, result.outcome]), [
    ['a', 'unknown'], ['b', 'sent-not-running'], ['c', 'still-running'], ['d', 'missing'], ['e', 'unknown'],
  ]);
  assert.deepEqual(sent, ['a', 'b', 'e']);
  assert.equal(describeAttempts(results[4]!.attempts), '第 1 次结果未知（连接断开）');
});

test('重载后继续：确定没送达时重发一次，第二次送达后读回恢复', async () => {
  const recorded = [row('a', 'running'), row('b', 'running')];
  const { port, sent } = fakePort([
    done => [row('a', done.filter(id => id === 'a').length >= 2 ? 'running' : 'idle'), row('b', 'idle')],
  ], (id, count) => id === 'a' ? (count === 1 ? 'not-sent' : 'sent') : 'not-sent');
  const results = await resumeInterruptedAgents(recorded, port, timing);
  assert.deepEqual(results.map(result => [result.agent.id, result.outcome]), [['a', 'resumed'], ['b', 'not-sent']]);
  assert.deepEqual(sent, ['a', 'a', 'b', 'b']);
  assert.equal(describeAttempts(results[0]!.attempts), '第 1 次确定没送达（SEND_FAILED：Agent not ready）；第 2 次已发送');
  assert.equal(results[1]!.attempts!.length, 2);
});

test('重载后继续：确定没送达后读回已在运行，不重发', async () => {
  const recorded = [row('a', 'running')];
  const { port, sent } = fakePort([
    () => [row('a', 'idle')],
    () => [row('a', 'running')],
  ], () => 'not-sent');
  const results = await resumeInterruptedAgents(recorded, port, timing);
  assert.equal(results[0]!.outcome, 'resumed');
  assert.deepEqual(sent, ['a']);
});

test('重载后继续：等 Provider 恢复可用再发，等不到的不发', async () => {
  const recorded = [row('a', 'running'), row('b', 'running', 'antigravity-2/model')];
  const providers = (reads: number): ProviderRow[] => [
    { provider: 'cloud-session', status: reads >= 2 ? 'available' : 'unavailable' },
    { provider: 'antigravity-2', status: 'unavailable' },
  ];
  const { port, sent, providerReads } = fakePort([
    () => [row('a', 'idle'), row('b', 'idle', 'antigravity-2/model')],
    done => [row('a', done.includes('a') ? 'running' : 'idle'), row('b', 'idle', 'antigravity-2/model')],
  ], () => 'sent', providers);
  const results = await resumeInterruptedAgents(recorded, port, timing);
  assert.deepEqual(results.map(result => [result.agent.id, result.outcome]), [['a', 'resumed'], ['b', 'provider-not-ready']]);
  assert.deepEqual(sent, ['a']);
  assert.ok(providerReads() >= 3, '应等到 cloud-session 可用后才发');
});

test('重载后继续：重载前就不是 available 的 Provider，回到原状态即算恢复', async () => {
  const recorded = [row('a', 'running', 'antigravity-2/model'), row('b', 'running')];
  const before: ProviderRow[] = [{ provider: 'antigravity-2', status: 'error' }, { provider: 'cloud-session', status: 'available' }];
  const providers = (reads: number): ProviderRow[] => reads === 0
    ? [{ provider: 'cloud-session', status: 'unavailable' }]
    : [{ provider: 'antigravity-2', status: 'error' }, { provider: 'cloud-session', status: 'available' }];
  const { port, sent } = fakePort([
    () => [row('a', 'idle', 'antigravity-2/model'), row('b', 'idle')],
    done => [row('a', done.includes('a') ? 'running' : 'idle', 'antigravity-2/model'), row('b', done.includes('b') ? 'running' : 'idle')],
  ], () => 'sent', providers);
  const results = await resumeInterruptedAgents(recorded, port, timing, before);
  assert.deepEqual(results.map(result => [result.agent.id, result.outcome]), [['a', 'resumed'], ['b', 'resumed']]);
  assert.deepEqual(sent, ['a', 'b']);
});

test('Provider 恢复判定：available 即恢复；重载前不是 available 时回到同一状态才算；重载前 available 的仍要等 available', () => {
  const before: ProviderRow[] = [{ provider: 'x', status: 'error' }, { provider: 'y', status: 'available' }];
  assert.equal(providerReady({ provider: 'x', status: 'error' }, before), true);
  assert.equal(providerReady({ provider: 'x', status: 'unavailable' }, before), false);
  assert.equal(providerReady({ provider: 'y', status: 'error' }, before), false);
  assert.equal(providerReady({ provider: 'y', status: 'available' }, before), true);
  assert.equal(providerReady({ provider: 'z', status: 'error' }, before), false, '重载前没有读到的只认 available');
  assert.equal(providerReady({ provider: 'z', status: 'error' }, []), false);
});

test('重载后继续：Provider 列表读不到时继续等，到时不发', async () => {
  const recorded = [row('a', 'running')];
  const { port, sent } = fakePort([() => [row('a', 'idle')]], () => 'sent', () => { throw new Error('daemon 重启中'); });
  const results = await resumeInterruptedAgents(recorded, port, timing);
  assert.equal(results[0]!.outcome, 'provider-not-ready');
  assert.deepEqual(sent, []);
});

test('重载后继续：先等会话停下，等待期内停下的算被打断', async () => {
  const recorded = [row('a', 'running')];
  const { port, sent } = fakePort([
    () => [row('a', 'running')],
    () => [row('a', 'error')],
    done => [row('a', done.length ? 'running' : 'error')],
  ], () => 'sent');
  const results = await resumeInterruptedAgents(recorded, port, timing);
  assert.equal(results[0]!.outcome, 'resumed');
  assert.deepEqual(sent, ['a']);
  assert.deepEqual(await resumeInterruptedAgents([], port, timing), []);
});

test('重载前再读：自己结束本轮的不发，新开始运行的也记下', () => {
  const hosted = ['cloud-session', 'antigravity-*'];
  const initial = [row('a', 'running'), row('b', 'running')];
  const { recorded, finished } = recheckBeforeReload(initial, [row('a', 'running'), row('b', 'idle'), row('c', 'running'), row('d', 'running', 'claude/opus')], hosted);
  assert.deepEqual(recorded.map(agent => agent.id), ['a', 'c']);
  assert.deepEqual(finished.map(agent => agent.id), ['b']);
});

test('加载后的步骤：有记下的会话时先继续会话，再照常验收定时任务模块', () => {
  assert.deepEqual(postActivationSteps({ activated: true, pluginRunning: true, role: 'compat', tracked: 2 }), ['resume', 'check-schedules']);
  assert.deepEqual(postActivationSteps({ activated: true, pluginRunning: true, role: 'main', tracked: 0 }), ['check-schedules']);
  assert.deepEqual(postActivationSteps({ activated: true, pluginRunning: true, role: 'provider', tracked: 1 }), ['resume']);
  assert.deepEqual(postActivationSteps({ activated: true, pluginRunning: false, role: 'compat', tracked: 1 }), ['resume']);
  assert.deepEqual(postActivationSteps({ activated: true, pluginRunning: false, role: 'compat', tracked: 0 }), []);
  assert.deepEqual(postActivationSteps({ activated: false, pluginRunning: true, role: 'compat', tracked: 1 }), []);
});
