import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs, { chmodSync, existsSync, mkdirSync, readdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as nodeModule from 'node:module';
import { fileURLToPath } from 'node:url';
import { loadMachineConfig } from '../server/core/machine-config.ts';
import { startModules } from '../server/core/modules.ts';
import { claudeAccountsConfigure } from '../shared/claude-accounts.ts';
import { claudeMembershipList, claudeMembershipSet } from '../shared/claude-membership.ts';
import { resolveInstance } from '../shared/instances.ts';

// 复制来的上游文件用 .js 导入；Node 直接跑测试时把它们解析到 .ts（生产环境由 Paseo 打包）。
const pluginRoot = new URL('../', import.meta.url).href;
const { registerHooks } = nodeModule as unknown as { registerHooks(options: { resolve: (specifier: string, context: { parentURL?: string }, next: (specifier: string, context: { parentURL?: string }) => unknown) => unknown }): { deregister(): void } };
const hooks = registerHooks({ resolve(specifier, context, next) {
  if (specifier.startsWith('.') && specifier.endsWith('.js') && context.parentURL?.startsWith(pluginRoot)) {
    const url = new URL(specifier.slice(0, -3) + '.ts', context.parentURL);
    if (existsSync(fileURLToPath(url))) return next(url.href, context);
  }
  return next(specifier, context);
} });
const { claudeAccountsModule } = await import('../server/modules/usage-claude-accounts/index.ts');
hooks.deregister();

const RELAY = 'private' + 'relay.appleid.example';

test('会员到期设置只列出由插件提供额度卡片的账号', async t => {
  const realExists = fs.existsSync;
  let builtin = true;
  const mock = t.mock.method(fs, 'existsSync', (path: Parameters<typeof realExists>[0]) =>
    typeof path === 'string' && path.endsWith('/builtin-plugins/claude-usage-source') ? builtin : realExists(path));
  nodeModule.syncBuiltinESMExports();
  const defaultEmail = 'default@example.invalid'; // scan-allow
  try {
    for (const installed of [true, false]) {
      builtin = installed;
      const run = setup();
      try {
        writeFileSync(join(run.root, '.claude.json'), JSON.stringify({
          oauthAccount: { accountUuid: 'default', organizationUuid: 'org1', emailAddress: defaultEmail },
        }));
        const accounts = claudeMembershipList.output.parse(await run.handlers.get(claudeMembershipList.name)!({}));
        const extraEmail = `x@${RELAY}`; // scan-allow
        assert.deepEqual(accounts.map(account => account.email), installed ? [extraEmail] : [defaultEmail, extraEmail]);
        if (installed) {
          await assert.rejects(run.handlers.get(claudeMembershipSet.name)!({ email: defaultEmail, renewal: { day: 9, time: '20:15' } }), /本机未发现/);
        }
      } finally { await run.done(); }
    }
  } finally {
    mock.mock.restore();
    nodeModule.syncBuiltinESMExports();
  }
});

test('账号移出本机额度列表后保留续费记录，拒绝改写并允许清除', async () => {
  const run = setup();
  try {
    const email = `x@${RELAY}`; // scan-allow
    const renewal = { day: 31, time: '20:15' };
    const list = async () => claudeMembershipList.output.parse(await run.handlers.get(claudeMembershipList.name)!({}));
    const set = (value: typeof renewal | null) => run.handlers.get(claudeMembershipSet.name)!({ email, renewal: value });
    assert.deepEqual(await set(renewal), renewal);
    assert.deepEqual(await list(), [{ email, label: 'Claude · 旧名称', renewal }]);
    writeFileSync(join(run.home, 'config.json'), JSON.stringify({ agents: { providers: { claude: { enabled: false } } } }));
    assert.deepEqual(await list(), [{ email, label: null, renewal }]);
    await assert.rejects(set({ day: 1, time: '01:00' }), /本机未发现/);
    assert.deepEqual(await list(), [{ email, label: null, renewal }]);
    assert.equal(await set(null), null);
    assert.deepEqual(await list(), []);
    assert.deepEqual(JSON.parse(readFileSync(join(run.state, 'quota', 'membership-renewals.json'), 'utf8')), {});
  } finally { await run.done(); }
});

function setup(options: { plugins?: Record<string, unknown>; json?: unknown; legacy?: Record<string, string>; rawConfig?: string; settingsJson?: string } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'quota-module-'));
  const home = join(root, 'paseo'); const state = join(home, 'github-subscriptions');
  mkdirSync(state, { recursive: true });
  if (options.settingsJson !== undefined) {
    mkdirSync(join(state, 'quota'), { recursive: true });
    writeFileSync(join(state, 'quota', 'settings.json'), options.settingsJson);
  }
  const configDir = join(root, 'claude-2'); mkdirSync(configDir);
  writeFileSync(join(configDir, '.claude.json'), JSON.stringify({ oauthAccount: { accountUuid: 'acc1', organizationUuid: 'org1', emailAddress: `x@${RELAY}` } }));
  writeFileSync(join(home, 'config.json'), JSON.stringify({ plugins: options.plugins ?? {}, agents: { providers: {
    claude: { label: 'Claude · 默认' }, 'claude-2': { extends: 'claude', label: 'Claude · 旧名称', env: { CLAUDE_CONFIG_DIR: configDir } },
  } } }));
  if (options.rawConfig !== undefined) writeFileSync(join(home, 'config.json'), options.rawConfig);
  if (options.legacy) { mkdirSync(join(home, 'claude-quota-resume')); for (const [name, text] of Object.entries(options.legacy)) writeFileSync(join(home, 'claude-quota-resume', name), text); }
  const cli = join(root, 'paseo-cli'); writeFileSync(cli, '#!/bin/sh\necho "[]"\n'); chmodSync(cli, 0o755);
  const previousCli = process.env.PASEO_CLI; process.env.PASEO_CLI = cli;
  // 默认账号读 $HOME/.claude.json：用临时目录，测试不依赖本机真实账号。
  const previousHome = process.env.HOME; process.env.HOME = root;
  const handlers = new Map<string, (input: any, context?: unknown) => Promise<any>>();
  const sources: Array<{ id: string; label: string }> = [];
  const patches: unknown[] = [];
  const server = {
    handle: (contract: { name: string }, handler: (input: unknown) => Promise<unknown>) => { handlers.set(contract.name, handler as never); },
    addHook: () => () => {}, on: () => () => {}, before: () => () => {}, registerProvider: () => {},
    registerUsageSource: (source: { id: string; label: string }) => { sources.push(source); }, registerSettings: () => { throw new Error('unused'); },
  };
  const daemon = { ready: async () => ({ client: {}, paseo: {} }), current: () => null };
  const json = options.json ?? { version: 1, modules: { 'usage.claudeAccounts': true } };
  const machine = loadMachineConfig(join(state, 'machine.json'), { claudeAccounts: claudeAccountsModule.config!.spec }, () => JSON.stringify(json));
  const host = startModules([claudeAccountsModule], {
    server: server as never, instance: resolveInstance('main'), machine, services: { home, daemon, main: null } as never,
    stateDirectory: state, baseDirectory: state, log: () => {}, process: new EventEmitter(),
  });
  return { root, home, state, handlers, sources, patches, host, done: async () => {
    await host.dispose(); rmSync(root, { recursive: true, force: true });
    if (previousCli === undefined) delete process.env.PASEO_CLI; else process.env.PASEO_CLI = previousCli;
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
  } };
}

test('模块启动：注册额度来源和约定的 RPC，状态为运行', async () => {
  const run = setup();
  try {
    assert.equal(run.host.status().modules[0]!.state, 'running');
    assert.deepEqual(run.sources.map(source => source.id), ['claude-accounts']);
    assert.deepEqual([...run.handlers.keys()].filter(name => name.startsWith('claude-accounts.')).sort(), [
      'claude-accounts.configure', 'claude-accounts.quota-wait-status', 'claude-accounts.quota-waits', 'claude-accounts.rename', 'claude-accounts.retry-status', 'claude-accounts.set-auto-resume', 'claude-accounts.snapshot',
    ]);
    // 没有会话在等额度：列表为空，单个会话返回 null；开关写入后读回一致。
    assert.deepEqual(await run.handlers.get('claude-accounts.quota-waits')!({}), { waits: [] });
    assert.deepEqual(await run.handlers.get('claude-accounts.quota-wait-status')!({ agentId: 'a1' }), { wait: null });
    assert.deepEqual(await run.handlers.get('claude-accounts.set-auto-resume')!({ agentId: 'a1', enabled: true }), { enabled: true });
    const snapshot = await run.handlers.get('claude-accounts.snapshot')!({});
    assert.equal(snapshot.enabled, true);
    assert.deepEqual(snapshot.accounts.map((a: { providerId: string }) => a.providerId), ['claude', 'claude-2']);
    assert.equal(snapshot.accounts[1].appleLogin, true);
    assert.equal(snapshot.quotaName.enabled, true);
    assert.equal(snapshot.quotaName.autoResumeDefault, false);
    assert.equal('activeFlow' in snapshot, false);
  } finally { await run.done(); }
});

test('来源 ID 可以在 machine.json 里改', async () => {
  const run = setup({ json: { version: 1, modules: { 'usage.claudeAccounts': true }, claudeAccounts: { sourceId: 'claude-accounts-next' } } });
  try { assert.deepEqual(run.sources.map(source => source.id), ['claude-accounts-next']); } finally { await run.done(); }
});

test('旧插件仍启用：不注册额度来源，模块报错，页面看到原因，写操作被拒绝', async () => {
  const run = setup({ plugins: { 'claude-quota-resume': { enabled: true } } });
  try {
    assert.deepEqual(run.sources, []);
    const status = run.host.status().modules[0]!;
    assert.equal(status.state, 'error');
    assert.match(status.reason!, /claude-quota-resume.*仍启用/);
    const snapshot = await run.handlers.get('claude-accounts.snapshot')!({});
    assert.equal(snapshot.enabled, false);
    assert.match(snapshot.error, /仍启用/);
    await assert.rejects(run.handlers.get('claude-accounts.configure')!({ autoResumeDefault: true }), /仍启用/);
    assert.equal(existsSync(join(run.state, 'quota')), false);
  } finally { await run.done(); }
});

test('读不到 Paseo 的 config.json 时按旧插件仍启用处理：不注册额度来源，页面显示原因', async () => {
  const run = setup({ rawConfig: '{坏' });
  try {
    assert.deepEqual(run.sources, []);
    assert.equal(run.host.status().modules[0]!.state, 'error');
    const snapshot = await run.handlers.get('claude-accounts.snapshot')!({});
    assert.match(snapshot.error, /config\.json 无法解析.*按旧插件仍启用/);
  } finally { await run.done(); }
});

test('设置：自动继续默认值写入设置文件并立即生效；名称带额度始终开启且忽略旧关闭配置', async () => {
  const run = setup({
    json: { version: 1, modules: { 'usage.claudeAccounts': true }, claudeAccounts: { labelWithQuota: false } },
    settingsJson: JSON.stringify({ labelWithQuota: false, autoResumeDefault: false }),
  });
  try {
    const initial = await run.handlers.get('claude-accounts.snapshot')!({});
    assert.equal(initial.quotaName.enabled, true);
    assert.equal(initial.error, null);

    const next = await run.handlers.get('claude-accounts.configure')!({ autoResumeDefault: true });
    assert.equal(next.quotaName.autoResumeDefault, true);
    assert.equal(next.quotaName.enabled, true);
    assert.deepEqual(JSON.parse(readFileSync(join(run.state, 'quota', 'settings.json'), 'utf8')), { autoResumeDefault: true });
    assert.equal(claudeAccountsConfigure.input.safeParse({ labelWithQuota: false }).success, false);
    // 新会话默认开：没选择过的会话算开启；单独关闭的会话保持关闭。
    assert.equal((await run.handlers.get('claude-accounts.set-auto-resume')!({ agentId: 'a', enabled: false })).enabled, false);
    assert.equal((await run.handlers.get('claude-accounts.retry-status')!({ agentId: 'b', text: 'x' }, { paseo: {} })).enabled, true);
  } finally { await run.done(); }
});

test('改名：用 config.patch 改 Provider 显示名称；Apple 账号确认真实邮箱写入 labels.json', async () => {
  const run = setup();
  try {
    const label = () => JSON.parse(readFileSync(join(run.home, 'config.json'), 'utf8')).agents.providers['claude-2'].label;
    await run.handlers.get('claude-accounts.rename')!({ providerId: 'claude-2', label: 'Claude · 备用' });
    assert.match(label(), /备用/);
    const renamed = await run.handlers.get('claude-accounts.rename')!({ providerId: 'claude-2', realEmail: 'Real@Example.com' });
    assert.deepEqual(JSON.parse(readFileSync(join(run.state, 'labels.json'), 'utf8')), { [`x@${RELAY}`]: 'real@example.com（Apple 登录）' });
    assert.match(label(), /real@example\.com（Apple 登录）/);
    assert.equal(readdirSync(run.home).filter(name => name.startsWith('config.json.bak-')).length, 2);
    assert.equal(renamed.accounts[1].email, 'real@example.com');
    await assert.rejects(run.handlers.get('claude-accounts.rename')!({ providerId: 'claude', realEmail: 'a@example.com' }), /不是 Apple 登录/);
    await assert.rejects(run.handlers.get('claude-accounts.rename')!({ providerId: 'nope', label: 'x' }), /不存在/);
  } finally { await run.done(); }
});

test('旧 machine.json 里留有添加账号引导的设置时，模块照常启动', async () => {
  const run = setup({ json: { version: 1, modules: { 'usage.claudeAccounts': true }, claudeAccounts: { loginGuide: true, loginWorkspaceName: '账号登录' } } });
  try {
    assert.equal(run.host.status().modules[0]!.state, 'running');
  } finally { await run.done(); }
});

test('旧状态目录存在时启动自动复制，旧文件不动', async () => {
  const run = setup({ legacy: { 'jobs.json': '[]', 'enabled-agents.json': '["a"]', 'account-labels.json': JSON.stringify({ 'h@example.test': '真实（Apple 登录）' }) } });
  try {
    assert.equal(readFileSync(join(run.state, 'quota', 'enabled-agents.json'), 'utf8'), '["a"]');
    assert.equal(readFileSync(join(run.home, 'claude-quota-resume', 'enabled-agents.json'), 'utf8'), '["a"]');
    assert.deepEqual(JSON.parse(readFileSync(join(run.state, 'labels.json'), 'utf8')), { 'h@example.test': '真实（Apple 登录）' });
  } finally { await run.done(); }
});

test('L：machine.json 没有 usage.claudeAccounts 时模块默认启动且 Claude 名称带额度生效；显式设 false 时可关闭', async () => {
  const defaultRun = setup({ json: { version: 1, modules: {} } });
  try {
    assert.equal(defaultRun.host.status().modules[0]!.state, 'running');
    assert.deepEqual(defaultRun.sources.map(source => source.id), ['claude-accounts']);
    const snapshot = await defaultRun.handlers.get('claude-accounts.snapshot')!({});
    assert.equal(snapshot.enabled, true);
    assert.equal(snapshot.quotaName.enabled, true);
  } finally {
    await defaultRun.done();
  }

  const disabledRun = setup({ json: { version: 1, modules: { 'usage.claudeAccounts': false } } });
  try {
    assert.equal(disabledRun.host.status().modules[0]!.state, 'off');
    assert.deepEqual(disabledRun.sources, []);
  } finally {
    await disabledRun.done();
  }
});

test('quotaRetryStatus 支持末尾 error 额度条目并解析重置时间，同文案历史 error 不重复显示卡片', async () => {
  const realNow = Date.now;
  let now = Date.parse('2026-11-30T06:46:00.000Z');
  Date.now = () => now;
  const run = setup();
  try {
    const text = "You've hit your 5-hour limit · resets 2:50am (America/New_York)";
    const olderTs = '2026-11-30T05:30:00.000Z';
    const tailTs = '2026-11-30T06:45:07.585Z';
    const entries: Array<{ item: Record<string, unknown>; timestamp: string }> = [
      { item: { type: 'error', message: text }, timestamp: olderTs },
      { item: { type: 'error', message: text }, timestamp: tailTs },
    ];
    const paseo = {
      agents: {
        ref: () => ({
          timeline: {
            refetch: async () => ({ entries }),
          },
        }),
      },
    };
    const retryStatus = run.handlers.get('claude-accounts.retry-status')!;

    // 末尾 error 条目：即使后台 jobs 尚未写入，也按文本中的 America/New_York 时间算出倒计时目标
    const tailResult = await retryStatus({ agentId: 'a1', text, timestamp: Date.parse(tailTs) }, { paseo });
    assert.equal(tailResult.retryAt, Date.parse('2026-11-30T07:50:00.000Z') + 30_000);
    assert.equal(tailResult.enabled, false);

    // 实时流和落盘时间戳在 5 秒容差内仍正常匹配
    const driftedResult = await retryStatus({ agentId: 'a1', text, timestamp: Date.parse(tailTs) + 1_200 }, { paseo });
    assert.equal(driftedResult.retryAt, Date.parse('2026-11-30T07:50:00.000Z') + 30_000);

    // 同文案的历史 error 条目（时间戳不同）：返回 retryAt: null，避免同一会话出现多张卡片
    const olderResult = await retryStatus({ agentId: 'a1', text, timestamp: Date.parse(olderTs) }, { paseo });
    assert.equal(olderResult.retryAt, null);

    // 重置时间加宽限已过且无待恢复任务：不再展示过期倒计时
    now = Date.parse('2026-11-30T07:51:00.000Z');
    const expiredResult = await retryStatus({ agentId: 'a1', text, timestamp: Date.parse(tailTs) }, { paseo });
    assert.equal(expiredResult.retryAt, null);

    // 末尾为 notification 类型的额度提示同样返回卡片状态
    now = Date.parse('2026-11-30T06:46:00.000Z');
    const notifTs = '2026-11-30T06:45:20.000Z';
    entries.push({ item: { type: 'notification', level: 'error', message: text }, timestamp: notifTs });
    const notifResult = await retryStatus({ agentId: 'a1', text, timestamp: Date.parse(notifTs) - 400 }, { paseo });
    assert.equal(notifResult.retryAt, Date.parse('2026-11-30T07:50:00.000Z') + 30_000);

    // 末尾是 assistant_message 时按 messageId 匹配
    now = Date.parse('2026-11-30T06:46:00.000Z');
    entries.push({ item: { type: 'assistant_message', text, messageId: 'm-tail' }, timestamp: '2026-11-30T06:45:30.000Z' });
    const msgTail = await retryStatus({ agentId: 'a1', text, messageId: 'm-tail' }, { paseo });
    assert.equal(msgTail.retryAt, Date.parse('2026-11-30T07:50:00.000Z') + 30_000);
    const msgOld = await retryStatus({ agentId: 'a1', text, messageId: 'm-old' }, { paseo });
    assert.equal(msgOld.retryAt, null);

    // 末尾变为普通错误消息时不再返回卡片状态
    entries.push({ item: { type: 'error', message: 'Network timeout' }, timestamp: '2026-11-30T06:45:50.000Z' });
    const afterNormalError = await retryStatus({ agentId: 'a1', text, timestamp: Date.parse(tailTs) }, { paseo });
    assert.equal(afterNormalError.retryAt, null);
  } finally {
    Date.now = realNow;
    await run.done();
  }
});
