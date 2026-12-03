import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadMachineConfig } from '../server/core/machine-config.ts';
import type { SharedDaemon } from '../server/core/daemon.ts';
import { resolveInstance } from '../shared/instances.ts';
import { quotaGateModule } from '../server/modules/providers-quota-gate/index.ts';
import { proxyAccount, proxyQuotaUrl, readProxyQuotas } from '../server/modules/providers-quota-gate/proxy.ts';
import { quotaFromReports } from '../server/modules/providers-quota-gate/reports.ts';
import { localQuotaReader } from '../server/modules/providers-quota-gate/reports.ts';
import { quotaProblems, quotaUsable, quotaWarnings } from '../server/modules/providers-quota-gate/rules.ts';
import { gateExcluded, gateExceptionLabel, toggleGateExclusion, quotaGateSnapshot, quotaGateConfigure } from '../shared/quota-gate.ts';

type UsageEntry = Parameters<typeof quotaFromReports>[0][number];
const window = (remainingPct: number) => ({ id: 'weekly', label: 'Weekly', remainingPct });
const usage = (sourceId: string, key: string, report: UsageEntry['report']): UsageEntry => ({
  sourceId, sourceLabel: sourceId, id: `${sourceId}:${key}`, fetchedAt: new Date().toISOString(), account: {}, report,
});
const available = (...windows: ReturnType<typeof window>[]): UsageEntry['report'] => ({ status: 'available', windows });

test('低于阈值只警告不拒绝，已耗尽、账号报错和代理报错拒绝', () => {
  assert.equal(quotaUsable({ allocationHint: 'normal', windows: [window(10)] }, 10), true);
  const low = { allocationHint: 'normal' as const, windows: [window(9.9)] };
  assert.deepEqual(quotaProblems(low), []);
  assert.match(quotaWarnings(low, 10)[0]!, /9\.9%/);
  assert.equal(quotaUsable(low, 10), false);
  assert.equal(quotaUsable({ allocationHint: 'unknown' }, 10), false);
  assert.match(quotaProblems({ allocationHint: 'avoid', windows: [window(0)] }).join(' '), /0%/);
  assert.deepEqual(quotaProblems({ error: '账号报错', upstream: { error: '上游报错' }, payableCredit: true }), ['账号报错', '上游报错']);
});

test('提示文案显示原窗口名，不显示 effective', () => {
  const pinned = usage('glm', 'glm-acp', available({ id: 'effective', label: 'Weekly limit', shortLabel: '7d', remainingPct: 8 } as never));
  assert.deepEqual(quotaWarnings(quotaFromReports([pinned], 'glm-acp', 'glm', undefined, 0), 10), ['7d 窗口剩余 8%']);
});

test('本机用户的 Claude 账号凭据缺失时拒绝，独立系统用户的账号不判定', async context => {
  const base = mkdtempSync(join(tmpdir(), 'quota-claude-'));
  context.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, '.paseo');
  mkdirSync(home);
  writeFileSync(join(home, 'config.json'), JSON.stringify({ agents: { providers: {
    'claude-gone': { extends: 'claude', env: { CLAUDE_CONFIG_DIR: join(base, '.claude-gone') } },
    'claude-other-user': { extends: 'claude', env: { CLAUDE_CONFIG_DIR: '/Users/someone-else/.claude' } },
  } } }));
  const client = { listUsageReports: async () => ({ reports: [] }), getProvidersSnapshot: async () => ({ entries: [] }) };
  const reader = localQuotaReader(client as never, home, new AbortController().signal);
  assert.match(quotaProblems(await reader.read('claude-gone'))[0]!, /未登录或登录已过期/);
  assert.equal(await reader.read('claude-other-user'), undefined);
});

test('Cursor 有其他可用池即放行，Antigravity 内置源与满额 1970 占位均识别且跳过阈值、拒绝 avoid', () => {
  const now = Date.parse('2026-11-27T04:20:00Z');
  const quotas = [
    usage('cursor', 'cursor', available(window(0), window(2))),
    usage('antigravity', 'hash-default', available({ ...window(100), resetsAt: '1970-01-01T00:00:00Z' } as never)),
    usage('antigravity-multi', 'agy-isolated', available(window(2))),
    usage('antigravity-multi', 'agy-full-epoch', available({ ...window(100), resetsAt: '1970-01-01T00:00:00Z' } as never)),
    usage('antigravity-multi', 'agy-exhausted', available(window(0))),
  ];
  assert.equal(quotaUsable(quotaFromReports(quotas, 'cursor', 'cursor', undefined, now), 10), true);
  assert.equal(quotaUsable(quotaFromReports(quotas, 'antigravity', 'antigravity', undefined, now), 10), true);
  assert.equal(quotaUsable(quotaFromReports(quotas, 'agy-isolated', 'antigravity', undefined, now), 10), true);
  assert.equal(quotaUsable(quotaFromReports(quotas, 'agy-full-epoch', 'antigravity', undefined, now), 10), true);
  assert.deepEqual(quotaProblems(quotaFromReports(quotas, 'agy-exhausted', 'antigravity', undefined, now)), [
    '额度已耗尽（allocationHint avoid）', 'Weekly 窗口剩余 0%',
  ]);
});

test('只读目标账户，新快照的账号错误覆盖历史额度，付费余额与无限额度放行', () => {
  const stale = usage('codex', 'default', available(window(100)));
  const exact = usage('codex-multi', 'codex', { status: 'error', error: '敏感错误原文' });
  assert.match(quotaProblems(quotaFromReports([stale, exact], 'codex', 'codex', undefined, 0))[0]!, /account\.error/);
  assert.equal(quotaFromReports([stale, exact], 'codex-other', 'codex', undefined, 0), undefined);
  const paid = usage('codex-multi', 'codex-paid', {
    status: 'available', windows: [window(0)], balances: [{ id: 'credits', label: 'Credits', unit: 'usd', remaining: 1 }],
  });
  assert.equal(quotaUsable(quotaFromReports([paid], 'codex-paid', 'codex', undefined, 0), 10), true);
  const unlimited = usage('codex-multi', 'codex-unlimited', {
    status: 'available', windows: [window(0)], details: [{ id: 'payable_credit', label: 'Credits', value: 'unlimited' }],
  });
  assert.equal(quotaUsable(quotaFromReports([unlimited], 'codex-unlimited', 'codex', undefined, 0), 10), true);
  const expired = usage('claude-accounts', 'key', {
    status: 'available', windows: [{ ...window(0), resetsAt: '2026-01-01T00:00:00Z' }],
  });
  const rated = quotaFromReports([expired], 'claude-isolated', 'claude', 'key', Date.parse('2026-01-02T00:00:00Z'));
  assert.equal(rated?.allocationHint, 'unknown');
});

test('Antigravity 内置额度未刷新时仍使用现有多账号报告，否则按未知处理', () => {
  const manual = usage('antigravity', 'default', { status: 'not_fetched' });
  const automatic = usage('antigravity-multi', 'antigravity', available(window(50)));
  assert.equal(quotaFromReports([manual], 'antigravity', 'antigravity', undefined, 0), undefined);
  assert.equal(quotaUsable(quotaFromReports([manual, automatic], 'antigravity', 'antigravity', undefined, 0), 10), true);
});

test('代理只查本机、不跟随重定向，按代理账户池评估且不上溯低额度阈值', async () => {
  const signal = new AbortController().signal;
  assert.equal(proxyQuotaUrl('codex', { OPENAI_BASE_URL: 'http://127.0.0.1:4040/path/v1' }, '/unused'), 'http://127.0.0.1:4040/path/v1/magpie/quotas');
  assert.equal(proxyQuotaUrl('codex', { OPENAI_BASE_URL: 'https://example.com/v1' }, '/unused'), undefined);
  const report = await readProxyQuotas('http://127.0.0.1:4040/v1/magpie/quotas', signal, async (_url, init) => {
    assert.equal(init?.redirect, 'error');
    return Response.json({ data: [
      { provider: 'grok', windows: [{ remaining: 0 }, { name: 'Total', remaining: 60 }] },
      { provider: 'codex', windows: [{ remaining: '0%' }] },
      { provider: 'codex', windows: [{ remaining: 2 }] },
      { provider: 'cursor', windows: [{ used: 100 }], balance: '$5.00' },
    ] });
  });
  assert.ok(report);
  assert.equal(quotaUsable(proxyAccount(report, 'codex-proxy', 'codex'), 10), true);
  assert.equal(quotaUsable(proxyAccount(report, 'cursor-proxy', 'cursor'), 10), true);
  assert.match(quotaProblems(proxyAccount(report, 'grok-proxy', 'grok'))[0]!, /avoid/);
  const failed = await readProxyQuotas('http://127.0.0.1:4040/v1/magpie/quotas', signal, async () => { throw new Error('受保护的报错'); });
  assert.ok(failed);
  assert.match(quotaProblems(proxyAccount(failed, 'grok', 'grok'))[0]!, /upstream\.error/);
});

test('创建钩子拒绝耗尽账号和有达标备选时的低额度账号，只列本机启用且额度通过的账号，未知额度警告后放行', async context => {
  const home = mkdtempSync(join(tmpdir(), 'quota-gate-'));
  context.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, 'config.json'), '{}');
  let hook: ((input: { request: { config: { cwd: string; provider: string } } }) => Promise<unknown>) | undefined;
  const client = {
    listUsageReports: async () => ({ reports: [
      usage('codex-multi', 'codex-empty', available(window(0))),
      usage('codex-multi', 'codex-spare', available(window(12))),
      usage('codex-multi', 'codex-low', available(window(0.5))),
      usage('codex-multi', 'codex-disabled', available(window(50))),
    ] }),
    getProvidersSnapshot: async () => ({ entries: ['codex-empty', 'codex-spare', 'codex-low', 'codex-disabled', 'codex-unknown'].map(provider => ({
      provider, enabled: provider !== 'codex-disabled', status: 'loading',
    })) }),
  };
  quotaGateModule.register({
    id: 'providers.quotaGate',
    server: {
      addHook: (name: string, handler: typeof hook) => { assert.equal(name, 'agent.create.before'); hook = handler; return () => {}; },
      handle: () => () => {},
    } as never,
    instance: resolveInstance('main'),
    machine: loadMachineConfig(join(home, 'machine.json'), {}),
    services: { home, daemon: { ready: async () => ({ client }) } } as never,
    config: quotaGateModule.config!.spec.fallback,
    stateDirectory: home,
    baseDirectory: home,
    fail: () => {},
    alert: () => {},
  });
  assert.ok(hook);
  const request = { config: { cwd: home, provider: 'codex-empty' } };
  await assert.rejects(hook({ request }), /codex-empty.*0%.*本机额度可用账号：codex-spare；本机额度未知账号（允许创建）：codex-unknown$/);
  const passing = { config: { cwd: home, provider: 'codex-spare' } };
  assert.equal(await hook({ request: passing }), passing);
  const low = { config: { cwd: home, provider: 'codex-low' } };
  await assert.rejects(hook({ request: low }), /codex-low.*低于 1%.*Weekly 窗口剩余 0\.5%.*本机额度可用账号：codex-spare；本机额度未知账号（允许创建）：codex-unknown$/);
  const warn = context.mock.method(console, 'warn', () => {});
  const unknown = { config: { cwd: home, provider: 'codex-unknown' } };
  assert.equal(await hook({ request: unknown }), unknown);
  assert.match(String(warn.mock.calls[0]?.arguments[0]), /codex-unknown.*额度未知/);
});

test('低额度账号在本机没有达标备选时（即使存在额度未知账号）警告后放行', async context => {
  const home = mkdtempSync(join(tmpdir(), 'quota-gate-'));
  context.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, 'config.json'), '{}');
  let hook: ((input: { request: { config: { cwd: string; provider: string } } }) => Promise<unknown>) | undefined;
  const client = {
    listUsageReports: async () => ({ reports: [
      usage('codex-multi', 'codex-low', available(window(0.5))),
      usage('codex-multi', 'codex-empty', available(window(0))),
    ] }),
    getProvidersSnapshot: async () => ({ entries: ['codex-low', 'codex-empty', 'antigravity'].map(provider => ({ provider, enabled: true, status: 'loading' })) }),
  };
  quotaGateModule.register({
    id: 'providers.quotaGate',
    server: {
      addHook: (_name: string, handler: typeof hook) => { hook = handler; return () => {}; },
      handle: () => () => {},
    } as never,
    instance: resolveInstance('main'),
    machine: loadMachineConfig(join(home, 'machine.json'), {}),
    services: { home, daemon: { ready: async () => ({ client }) } } as never,
    config: quotaGateModule.config!.spec.fallback,
    stateDirectory: home,
    baseDirectory: home,
    fail: () => {},
    alert: () => {},
  });
  assert.ok(hook);
  const warn = context.mock.method(console, 'warn', () => {});
  const low = { config: { cwd: home, provider: 'codex-low' } };
  assert.equal(await hook({ request: low }), low);
  assert.match(String(warn.mock.calls[0]?.arguments[0]), /codex-low.*低于 1%.*没有达标账号，允许创建会话/);
});

test('机器配置默认阈值、显式覆盖和非法值校验', () => {
  const sections = { quotaGate: quotaGateModule.config!.spec };
  assert.deepEqual(loadMachineConfig('unused', sections, () => '{"version":1}').section('quotaGate'), { ok: true, value: { minRemainingPct: 1, excludeProviders: [] } });
  assert.deepEqual(loadMachineConfig('unused', sections, () => '{"version":1,"quotaGate":{"minRemainingPct":0}}').section('quotaGate'), { ok: true, value: { minRemainingPct: 0, excludeProviders: [] } });
  assert.deepEqual(loadMachineConfig('unused', sections, () => '{"version":1,"quotaGate":{"excludeProviders":["codex","codex-*"]}}').section('quotaGate'), { ok: true, value: { minRemainingPct: 1, excludeProviders: ['codex', 'codex-*'] } });
  assert.equal(loadMachineConfig('unused', sections, () => '{"version":1,"quotaGate":{"minRemainingPct":101}}').section('quotaGate').ok, false);
  assert.equal(loadMachineConfig('unused', sections, () => '{"version":1,"quotaGate":{"excludeProviders":[""]}}').section('quotaGate').ok, false);
});

test('excludeProviders 命中的 Provider 完全跳过额度检查，未命中的仍走门控', async context => {
  const home = mkdtempSync(join(tmpdir(), 'quota-gate-exclude-'));
  context.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, 'config.json'), '{}');
  let hook: ((input: { request: { config: { cwd: string; provider: string } } }) => Promise<unknown>) | undefined;
  let readyCalls = 0;
  const ready: SharedDaemon['ready'] = () => { readyCalls++; throw new Error('不应读取额度'); };
  quotaGateModule.register({
    id: 'providers.quotaGate',
    server: {
      addHook: (name: string, handler: typeof hook) => { assert.equal(name, 'agent.create.before'); hook = handler; return () => {}; },
      handle: () => () => {},
    } as never,
    instance: resolveInstance('main'),
    machine: loadMachineConfig(join(home, 'machine.json'), {}),
    services: { home, daemon: { ready } } as never,
    config: { minRemainingPct: 10, excludeProviders: ['codex*', 'claude-user'] },
    stateDirectory: home,
    baseDirectory: home,
    fail: () => {},
    alert: () => {},
  });
  assert.ok(hook);
  for (const provider of ['codex', 'codex-2', 'claude-user']) {
    const request = { config: { cwd: home, provider } };
    assert.equal(await hook({ request }), request);
  }
  assert.equal(readyCalls, 0);
  // 未列出的 Provider 仍进入额度读取（ready 抛错即证明走到了读取路径）。
  await assert.rejects(hook({ request: { config: { cwd: home, provider: 'grok' } } }), /不应读取额度/);
});

test('toggleGateExclusion：精确添加、精确移除、通配按本机 Provider 展开，无关模式保持', () => {
  assert.deepEqual(toggleGateExclusion([], 'codex', true, ['codex', 'grok']), ['codex']);
  assert.deepEqual(toggleGateExclusion(['codex'], 'codex', true, ['codex']), ['codex']);
  assert.deepEqual(toggleGateExclusion(['codex', 'grok'], 'codex', false, ['codex', 'grok', 'glm']), ['grok']);
  assert.deepEqual(toggleGateExclusion(['codex*'], 'codex-2', false, ['codex', 'codex-2', 'codex-3', 'grok']), ['codex', 'codex-3']);
  assert.deepEqual(toggleGateExclusion(['codex*', 'grok'], 'grok', false, ['codex', 'codex-2', 'grok']), ['codex*']);
  assert.equal(gateExcluded(['codex', 'codex-*'], 'codex-3'), true);
  assert.equal(gateExceptionLabel('codex', [{ id: 'codex', label: 'Codex · a@example.com' }]), 'Codex · a@example.com');
  assert.equal(gateExceptionLabel('codex*', [{ id: 'codex', label: 'Codex · a@example.com' }]), 'codex*');
  assert.equal(gateExceptionLabel('missing', []), 'missing');
});

test('snapshot 列出本机 Provider，configure 写回 machine.json 并让钩子立即生效', async context => {
  const base = mkdtempSync(join(tmpdir(), 'quota-gate-rpc-'));
  context.after(() => rmSync(base, { recursive: true, force: true }));
  const configPath = join(base, 'machine.json');
  writeFileSync(configPath, JSON.stringify({ version: 1, quotaGate: { excludeProviders: ['grok'] } }));
  const home = join(base, '.paseo');
  mkdirSync(home);
  writeFileSync(join(home, 'config.json'), '{}');
  const handlers = new Map<string, (input: unknown) => Promise<unknown>>();
  let hook: ((input: { request: { config: { cwd: string; provider: string } } }) => Promise<unknown>) | undefined;
  let reportCalls = 0;
  const client = {
    listUsageReports: async () => { reportCalls += 1; return { reports: [] }; },
    getProvidersSnapshot: async () => ({
      entries: [
        { provider: 'codex', label: 'Codex', enabled: true, status: 'ok' },
        { provider: 'grok', enabled: false, status: 'ok' },
      ],
    }),
  };
  const machine = loadMachineConfig(configPath, { quotaGate: quotaGateModule.config!.spec });
  const section = machine.section<{ minRemainingPct: number; excludeProviders: string[] }>('quotaGate');
  assert.equal(section.ok, true);
  if (!section.ok) return;
  quotaGateModule.register({
    id: 'providers.quotaGate',
    server: {
      addHook: (name: string, handler: typeof hook) => { assert.equal(name, 'agent.create.before'); hook = handler; return () => {}; },
      handle: (contract: { name: string }, handler: (input: unknown) => Promise<unknown>) => { handlers.set(contract.name, handler as never); return () => {}; },
    } as never,
    instance: resolveInstance('main'),
    machine,
    services: { home, daemon: { ready: async () => ({ client }) } } as never,
    config: section.value,
    stateDirectory: home,
    baseDirectory: home,
    fail: () => {},
    alert: () => {},
  });
  assert.ok(hook);
  assert.deepEqual(await handlers.get(quotaGateSnapshot.name)!({}), {
    minRemainingPct: 1,
    excludeProviders: ['grok'],
    providers: [
      { id: 'codex', label: 'Codex', enabled: true },
      { id: 'grok', label: null, enabled: false },
    ],
  });
  // glm 未被排除：进入额度读取路径（listUsageReports 被调用），额度未知时放行。
  const warn = context.mock.method(console, 'warn', () => {});
  const gated = { config: { cwd: home, provider: 'glm' } };
  assert.equal(await hook({ request: gated }), gated);
  assert.equal(reportCalls, 1);
  warn.mock.restore();
  // 保存后 codex* 立即生效，不需要重载插件，也不再读本机额度。
  await handlers.get(quotaGateConfigure.name)!({ excludeProviders: ['grok', 'codex*'] });
  const saved = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.deepEqual(saved.quotaGate, { minRemainingPct: 1, excludeProviders: ['grok', 'codex*'] });
  for (const provider of ['codex', 'codex-2']) {
    const request = { config: { cwd: home, provider } };
    assert.equal(await hook({ request }), request);
  }
  assert.equal(reportCalls, 1);
});

test('Antigravity 按请求模型的模型族分别判定额度，并正确处理单族耗尽与双族耗尽', async context => {
  const now = Date.parse('2026-12-01T05:00:00Z');
  const agyWindow = (id: string, shortLabel: string, remainingPct: number) => ({ id, label: shortLabel, shortLabel, remainingPct });

  // 场景 1（复现用户截图）：Gemini 仍有额度，Claude & GPT wk=0%
  const geminiOnlyReports = [
    usage('antigravity-multi', 'antigravity-2', available(
      agyWindow('gemini-weekly', 'Gemini wk', 15) as never,
      agyWindow('gemini-5h', 'Gemini 5h', 99) as never,
      agyWindow('3p-weekly', 'Claude and GPT wk', 0) as never,
    )),
    usage('antigravity-multi', 'antigravity', available(
      agyWindow('gemini-weekly', 'Gemini wk', 86) as never,
      agyWindow('gemini-5h', 'Gemini 5h', 91) as never,
      agyWindow('3p-weekly', 'Claude and GPT wk', 100) as never,
    )),
  ];
  assert.equal(quotaUsable(quotaFromReports(geminiOnlyReports, 'antigravity-2', 'antigravity', undefined, now, 'gemini-pro-orchestrator-neon'), 1), true);
  assert.equal(quotaUsable(quotaFromReports(geminiOnlyReports, 'antigravity-2', 'antigravity', undefined, now, 'gemini-4-neon'), 1), true);
  assert.equal(quotaUsable(quotaFromReports(geminiOnlyReports, 'antigravity-2', 'antigravity', undefined, now), 1), true);
  for (const model of ['claude-opus-5-5', 'gpt-oss-120b-medium']) {
    const problems = quotaProblems(quotaFromReports(geminiOnlyReports, 'antigravity-2', 'antigravity', undefined, now, model));
    assert.deepEqual(problems, ['额度已耗尽（allocationHint avoid）', 'Claude and GPT wk 窗口剩余 0%']);
  }

  // 场景 2：反向场景，Gemini wk=0%（即使 5h=99% 也算该族耗尽），但 3P 100%
  const threePOnlyReports = [
    usage('antigravity-multi', 'antigravity-2', available(
      agyWindow('gemini-weekly', 'Gemini wk', 0) as never,
      agyWindow('gemini-5h', 'Gemini 5h', 99) as never,
      agyWindow('3p-weekly', 'Claude and GPT wk', 100) as never,
    )),
  ];
  assert.deepEqual(
    quotaProblems(quotaFromReports(threePOnlyReports, 'antigravity-2', 'antigravity', undefined, now, 'gemini-4-neon')),
    ['额度已耗尽（allocationHint avoid）', 'Gemini wk 窗口剩余 0%'],
  );
  assert.equal(quotaUsable(quotaFromReports(threePOnlyReports, 'antigravity-2', 'antigravity', undefined, now, 'claude-sonnet-5-5'), 1), true);

  // 场景 3：双族均耗尽（gemini-5h 仍 99% 但两族各自 weekly=0%），未指定模型时也应判 avoid
  const bothExhaustedReports = [
    usage('antigravity-multi', 'antigravity-2', available(
      agyWindow('gemini-weekly', 'Gemini wk', 0) as never,
      agyWindow('gemini-5h', 'Gemini 5h', 99) as never,
      agyWindow('3p-weekly', 'Claude and GPT wk', 0) as never,
    )),
  ];
  assert.equal(quotaFromReports(bothExhaustedReports, 'antigravity-2', 'antigravity', undefined, now)?.allocationHint, 'avoid');

  // 场景 4：agent.create.before 钩子端到端
  const base = mkdtempSync(join(tmpdir(), 'quota-gate-agy-'));
  context.after(() => rmSync(base, { recursive: true, force: true }));
  writeFileSync(join(base, 'config.json'), JSON.stringify({
    agents: { providers: { antigravity: {}, 'antigravity-2': { command: ['/usr/local/bin/agy-paseo', 'acp'] } } },
  }));
  let hook: ((input: { request: { config: { cwd: string; provider: string; model?: string } } }) => Promise<unknown>) | undefined;
  const client = {
    listUsageReports: async () => ({ reports: geminiOnlyReports }),
    getProvidersSnapshot: async () => ({
      entries: [
        { provider: 'antigravity', enabled: true, status: 'available' },
        { provider: 'antigravity-2', enabled: true, status: 'available' },
      ],
    }),
  };
  quotaGateModule.register({
    id: 'providers.quotaGate',
    server: {
      addHook: (_name: string, handler: typeof hook) => { hook = handler; return () => {}; },
      handle: () => () => {},
    } as never,
    instance: resolveInstance('main'),
    machine: loadMachineConfig(join(base, 'machine.json'), {}),
    services: { home: base, daemon: { ready: async () => ({ client }) } } as never,
    config: quotaGateModule.config!.spec.fallback,
    stateDirectory: base,
    baseDirectory: base,
    fail: () => {},
    alert: () => {},
  });
  assert.ok(hook);
  const reqOrchestrator = { config: { cwd: base, provider: 'antigravity-2', model: 'gemini-pro-orchestrator-neon' } };
  assert.equal(await hook({ request: reqOrchestrator }), reqOrchestrator);
  const reqClaude = { config: { cwd: base, provider: 'antigravity-2', model: 'claude-opus-5-5' } };
  await assert.rejects(hook({ request: reqClaude }), /Claude and GPT wk 窗口剩余 0%.*本机额度可用账号：antigravity$/);
});
