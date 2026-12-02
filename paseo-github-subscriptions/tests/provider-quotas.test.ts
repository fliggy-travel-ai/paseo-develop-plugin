import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginServerContext } from '@getpaseo/plugin/server';
import type { UsageSourceRegistration } from '@getpaseo/plugin/server/usage';
import { resolveInstance } from '../shared/instances.ts';
import { loadMachineConfig } from '../server/core/machine-config.ts';
import { startModules } from '../server/core/modules.ts';
import { SharedDaemon } from '../server/core/daemon.ts';
import {
  providerQuotasModule,
  registerProviderQuotasRpcs,
} from '../server/modules/usage-provider-quotas/index.ts';
import {
  builtinPluginIdsFor,
  normalizeHideBuiltinId,
  normalizeUsagePins,
} from '../server/modules/usage-provider-quotas/hide-builtin.ts';
import { sanitizeUsageReport } from '../server/modules/usage-provider-quotas/server/usage-display.ts';
import { parseTokenHubCredits } from '../server/modules/usage-provider-quotas/server/token-hub-quota.ts';
import { discoverMagpieAccounts, fetchMagpieUsage } from '../server/modules/usage-provider-quotas/server/magpie.ts';
import type { Services } from '../server/modules/types.ts';

function createFakeEnv(options: {
  machineJson?: Record<string, unknown>;
  paseoConfigJson?: Record<string, unknown>;
}) {
  const root = mkdtempSync(join(tmpdir(), 'ghsub-quotas-test-'));
  const machinePath = join(root, 'machine.json');
  if (options.machineJson) {
    writeFileSync(machinePath, JSON.stringify(options.machineJson, null, 2));
  }
  if (options.paseoConfigJson) {
    writeFileSync(join(root, 'config.json'), JSON.stringify(options.paseoConfigJson, null, 2));
  }

  const usageSources: UsageSourceRegistration[] = [];
  const handlers = new Map<string, (input: any, ctx?: any) => Promise<any>>();
  const server = {
    registerProvider() {},
    registerUsageSource(source: UsageSourceRegistration) {
      usageSources.push(source);
    },
    handle(contract: { name: string }, handler: (input: any, ctx?: any) => Promise<any>) {
      handlers.set(contract.name, handler);
    },
    addHook() {
      return () => {};
    },
  } as unknown as PluginServerContext;

  const daemon = new SharedDaemon(root, (async () => ({
    paseo: {} as never,
    client: {} as never,
    approve: async () => {},
    respond: async () => {},
    async close() {},
  })) as never);

  const services: Services = { home: root, daemon, main: null };
  const sections = {
    [providerQuotasModule.config!.section]: providerQuotasModule.config!.spec,
  };
  const machine = loadMachineConfig(machinePath, sections);

  return { root, machinePath, usageSources, handlers, server, services, machine };
}

test('usage.providerQuotas：默认关闭时不注册任何额度来源', () => {
  const { usageSources, server, services, machine, root } = createFakeEnv({
    machineJson: {
      version: 1,
      providerQuotas: {
        sources: ['antigravity', 'codex-multi'],
      },
    },
  });

  const host = startModules([providerQuotasModule], {
    server,
    instance: resolveInstance('main'),
    machine,
    services,
    stateDirectory: root,
    baseDirectory: root,
  });

  assert.equal(usageSources.length, 0);
  assert.equal(host.status().modules[0]?.state, 'off');
});

test('usage.providerQuotas：按配置开关逐个来源启用，并确保 glm 只注册一次', () => {
  const { usageSources, server, services, machine, root } = createFakeEnv({
    machineJson: {
      version: 1,
      modules: { 'usage.providerQuotas': true },
      providerQuotas: {
        sources: ['antigravity', 'codex-multi', 'glm', 'glm', 'qoder'],
        hideBuiltin: ['codex', 'zai-usage-source'],
      },
    },
  });

  const host = startModules([providerQuotasModule], {
    server,
    instance: resolveInstance('main'),
    machine,
    services,
    stateDirectory: root,
    baseDirectory: root,
  });

  assert.equal(host.status().modules[0]?.state, 'running');
  assert.deepEqual(
    usageSources.map(s => s.id),
    // 机器配置里的旧 ID antigravity 按改名后的 antigravity-multi 注册。
    ['antigravity-multi', 'codex-multi', 'qoder', 'glm'],
  );
});

test('usage.providerQuotas：旧插件 provider-quotas-usage-source 仍启用时跳过冲突来源并报错', () => {
  const { usageSources, handlers, server, services, machine, root } = createFakeEnv({
    machineJson: {
      version: 1,
      modules: { 'usage.providerQuotas': true },
      providerQuotas: {
        sources: ['antigravity', 'codex-multi'],
      },
    },
    paseoConfigJson: {
      plugins: {
        'provider-quotas-usage-source': {
          source: 'directory',
          path: '/tmp/provider-quotas-usage-source',
          enabled: true,
        },
      },
    },
  });

  const host = startModules([providerQuotasModule], {
    server,
    instance: resolveInstance('main'),
    machine,
    services,
    stateDirectory: root,
    baseDirectory: root,
  });

  assert.equal(usageSources.length, 0);
  const modStatus = host.status().modules[0];
  assert.equal(modStatus?.state, 'error');
  assert.match(modStatus?.reason ?? '', /provider-quotas-usage-source/);

  return handlers.get('provider-quotas.snapshot')!({}).then(snap => {
    assert.equal(snap.skippedConflicts.length, 2);
    assert.equal(snap.skippedConflicts[0].legacyPluginId, 'provider-quotas-usage-source');
    assert.match(snap.error ?? '', /provider-quotas-usage-source/);
  });
});

test('usage.providerQuotas：Mac Mini 旧插件 glm-usage-source 仍启用时只跳过 glm 并保留其余来源', async () => {
  const { usageSources, handlers, server, services, machine, root } = createFakeEnv({
    machineJson: {
      version: 1,
      modules: { 'usage.providerQuotas': true },
      providerQuotas: {
        sources: ['codex-multi', 'glm'],
      },
    },
    paseoConfigJson: {
      plugins: {
        'provider-quotas-usage-source': {
          source: 'directory',
          path: '/tmp/provider-quotas-usage-source',
          enabled: false,
        },
        'glm-usage-source': {
          source: 'directory',
          path: '/tmp/glm-usage-source',
          enabled: true,
        },
      },
    },
  });

  const host = startModules([providerQuotasModule], {
    server,
    instance: resolveInstance('main'),
    machine,
    services,
    stateDirectory: root,
    baseDirectory: root,
  });

  assert.deepEqual(usageSources.map(s => s.id), ['codex-multi']);
  assert.equal(host.status().modules[0]?.state, 'error');

  const snap = await handlers.get('provider-quotas.snapshot')!({});
  assert.deepEqual(snap.skippedConflicts, [
    {
      sourceId: 'glm',
      legacyPluginId: 'glm-usage-source',
      reason: '旧插件 glm-usage-source 仍启用，已跳过额度来源 glm',
    },
  ]);
});

test('provider-quotas.* RPC：模块未开启时也能查看快照并修改配置，写回 machine.json 且标记 reloadRequired: true', async () => {
  const { machinePath, handlers, server, services } = createFakeEnv({
    machineJson: {
      version: 1,
    },
  });

  registerProviderQuotasRpcs({ server, machinePath, services });

  const initial = await handlers.get('provider-quotas.snapshot')!({});
  assert.deepEqual(initial, {
    enabled: false,
    enabledSources: [],
    hideBuiltin: [],
    hideBuiltinApplied: false,
    skippedConflicts: [],
    reloadRequired: false,
    error: null,
  });

  const updated = await handlers.get('provider-quotas.configure')!({
    enabled: true,
    enabledSources: ['antigravity', 'codex-multi', 'qoder'],
    hideBuiltin: ['codex', 'grok'],
  });

  assert.deepEqual(updated, {
    enabled: true,
    enabledSources: ['antigravity-multi', 'codex-multi', 'qoder'],
    hideBuiltin: ['codex', 'grok'],
    hideBuiltinApplied: false,
    skippedConflicts: [],
    reloadRequired: true,
    error: null,
  });

  const savedMachine = JSON.parse(readFileSync(machinePath, 'utf8'));
  assert.equal(savedMachine.modules['usage.providerQuotas'], true);
  assert.deepEqual(savedMachine.providerQuotas, {
    sources: ['antigravity-multi', 'codex-multi', 'qoder'],
    hideBuiltin: ['codex', 'grok'],
  });
});

test('usage.providerQuotas：隐藏内置额度来源配置项与侧栏固定项过滤、脱敏及 TokenHub 计算', async () => {
  assert.equal(normalizeHideBuiltinId('codex'), 'codex');
  assert.equal(normalizeHideBuiltinId('zai-usage-source'), 'zai');
  assert.equal(normalizeHideBuiltinId('unknown-source'), null);
  assert.deepEqual(builtinPluginIdsFor(['codex', 'grok-usage-source', 'codex']), [
    'codex-usage-source',
    'grok-usage-source',
  ]);

  const normalizedPins = normalizeUsagePins(
    [
      { sourceId: 'codex', windowId: '5h' },
      { sourceId: 'codex-multi', windowId: 'weekly' },
      { sourceId: 'codex-multi', windowId: 'effective' },
      { sourceId: 'claude-browser', windowId: '5h' },
    ],
    { hideBuiltin: ['codex'] },
  );
  assert.deepEqual(normalizedPins, [
    { sourceId: 'codex-multi', windowId: 'effective' },
    { sourceId: 'claude-browser', windowId: '5h' },
  ]);

  const sanitized = sanitizeUsageReport(
    {
      status: 'available',
      planLabel: 'Enterprise',
      windows: [{ id: 'effective', label: '5-hour limit', summary: true, remainingPct: 80 }],
      details: [{ id: 'provider_id', label: 'Provider ID', value: 'codex' }],
    },
    Date.parse('2026-11-09T00:00:00Z'),
  );
  assert.equal(sanitized.status, 'available');

  const credits = parseTokenHubCredits(
    {
      errorCode: 0,
      data: {
        zoneId: 'Asia/Shanghai',
        cycle: { startDate: '2026-11-01', nextStartDate: '2026-12-01' },
      },
    },
    {
      errorCode: 0,
      data: [
        {
          quotaPolicyCount: 1,
          credits: 250,
          quotaPolicy: { type: 0, creditsQuota: 1000 },
        },
      ],
    },
    Date.parse('2026-11-09T00:00:00Z'),
  );
  assert.equal(credits.total, 1000);
  assert.equal(credits.used, 250);
  assert.equal(credits.remaining, 750);
  assert.equal(credits.remainingPct, 75);
});


import { readdirSync } from 'node:fs';

test('provider-quotas.configure：machine.json 损坏时报错，不覆盖；写入前备份', async () => {
  const { root, machinePath, handlers, server, services } = createFakeEnv({ machineJson: { version: 1, modules: { 'usage.providerQuotas': true } } });
  registerProviderQuotasRpcs({ server, machinePath, services });
  const ok = await handlers.get('provider-quotas.configure')!({ enabledSources: ['glm'] });
  assert.equal(ok.error, null);
  assert.equal(readdirSync(root).filter(name => name.startsWith('machine.json.bak-')).length, 1);
  writeFileSync(machinePath, '{坏');
  const failed = await handlers.get('provider-quotas.configure')!({ enabledSources: ['qoder'] });
  assert.match(failed.error, /machine\.json 无法解析/);
  assert.equal(readFileSync(machinePath, 'utf8'), '{坏');
  const snapshot = await handlers.get('provider-quotas.snapshot')!({});
  assert.match(snapshot.error, /machine\.json 无法解析/);
});

import { syncHideBuiltinUsage } from '../client/paseo-internal.ts';

test('client/paseo-internal：只在显示计算层过滤，不改写持久化存储；清空 hideBuiltin 后原固定项可恢复，模块未命中时返回 applied: false', async () => {
  const { machinePath, handlers, server, services } = createFakeEnv({ machineJson: { version: 1, providerQuotas: { sources: [], hideBuiltin: ['codex', 'grok-usage-source'] } } });
  registerProviderQuotasRpcs({ server, machinePath, services });
  const snapshot = await handlers.get('provider-quotas.snapshot')!({});
  assert.deepEqual(snapshot.hideBuiltin, ['codex', 'grok']);
  // 服务端不伪造客户端生效状态
  assert.equal(snapshot.hideBuiltinApplied, false);

  // 无宿主内部模块时如实返回 applied: false
  const notApplied = syncHideBuiltinUsage(snapshot.hideBuiltin, {});
  assert.equal(notApplied.applied, false);

  const originalPins = [
    { sourceId: 'codex', windowId: '5h' },
    { sourceId: 'grok', windowId: 'daily' },
    { sourceId: 'codex-multi', windowId: 'weekly' },
    { sourceId: 'codex-multi', windowId: 'effective' },
    { sourceId: 'claude-browser', windowId: '5h' },
  ];
  let storageWritten = false;
  const viewMod = {
    settleReports: (_cur: any, next: any) => next,
    upsertReport: (cur: any, item: any) => [...(cur ?? []), item],
    resolveUsageView: (input: any) => ({ kind: 'ready', reports: input.reports }),
  };
  const pinsMod = {
    effectiveUsagePins: (prefs: any, reports: any) =>
      prefs?.pins ?? reports.map((r: any) => ({ sourceId: r.sourceId, windowId: 'effective' })),
  };

  // 使用任意非固定模块编号（如 7001 / 7002）验证按导出特征发现模块
  const metroRequire = Object.assign(
    (id: number) => (id === 7001 ? viewMod : id === 7002 ? pinsMod : null),
    {
      getModules: () => ({
        7001: { isInitialized: true, publicModule: { exports: viewMod } },
        7002: { isInitialized: true, publicModule: { exports: pinsMod } },
      }),
    },
  );

  const appliedRes = syncHideBuiltinUsage(snapshot.hideBuiltin, {
    localStorage: {
      getItem: () => JSON.stringify({ usage: { pins: originalPins } }),
      setItem: () => {
        storageWritten = true;
      },
    },
    __r: metroRequire,
  });
  assert.equal(appliedRes.applied, true);
  assert.equal(storageWritten, false, '不应改写 localStorage 中的 @paseo:app-settings');

  const rawReports = [
    { id: 'r1', sourceId: 'codex' },
    { id: 'r2', sourceId: 'grok' },
    { id: 'r3', sourceId: 'codex-multi' },
    { id: 'r4', sourceId: 'zai' },
  ];
  assert.deepEqual(viewMod.settleReports([], rawReports), [
    { id: 'r3', sourceId: 'codex-multi' },
    { id: 'r4', sourceId: 'zai' },
  ]);
  assert.deepEqual(viewMod.resolveUsageView({ reports: rawReports }).reports, [
    { id: 'r3', sourceId: 'codex-multi' },
    { id: 'r4', sourceId: 'zai' },
  ]);
  assert.deepEqual(pinsMod.effectiveUsagePins({ pins: originalPins }, rawReports), [
    { sourceId: 'codex-multi', windowId: 'effective' },
    { sourceId: 'claude-browser', windowId: '5h' },
  ]);

  // 清空 hideBuiltin 后，原本固定的 codex 和 grok 立即恢复
  syncHideBuiltinUsage([], { __r: metroRequire });
  assert.deepEqual(pinsMod.effectiveUsagePins({ pins: originalPins }, rawReports), [
    { sourceId: 'codex', windowId: '5h' },
    { sourceId: 'grok', windowId: 'daily' },
    { sourceId: 'codex-multi', windowId: 'effective' },
    { sourceId: 'claude-browser', windowId: '5h' },
  ]);

  // K：当 __r 没有 getModules 时（正式版包），绝不按固定编号调用 __r(id)，如实返回 applied: false
  const calledIds: number[] = [];
  const metroWithoutGetModules = (id: number) => {
    calledIds.push(id);
    return null;
  };
  const noGetModulesRes = syncHideBuiltinUsage(['codex'], { __r: metroWithoutGetModules });
  assert.equal(noGetModulesRes.applied, false);
  assert.deepEqual(calledIds, [], '没有 getModules 时不应调用 __r(编号)');
});

test('读不到 Paseo 的 config.json 时按旧插件仍启用处理：全部来源跳过，模块出错', () => {
  const { root, usageSources, server, services, machine } = createFakeEnv({ machineJson: { version: 1, modules: { 'usage.providerQuotas': true }, providerQuotas: { sources: ['glm', 'qoder'] } } });
  writeFileSync(join(root, 'config.json'), '{坏');
  const host = startModules([providerQuotasModule], { server, instance: resolveInstance('main'), machine, services, stateDirectory: root, baseDirectory: root });
  assert.deepEqual(usageSources, []);
  assert.equal(host.status().modules[0]?.state, 'error');
  assert.match(host.status().modules[0]?.reason ?? '', /config\.json 无法解析/);
});

test('“需要重载”由实际注册的来源推出：配置变化后为 true，重新注册后自动清除', async () => {
  const env = createFakeEnv({ machineJson: { version: 1, modules: { 'usage.providerQuotas': true }, providerQuotas: { sources: ['glm'] } } });
  const start = () => startModules([providerQuotasModule], { server: env.server, instance: resolveInstance('main'), machine: loadMachineConfig(env.machinePath, { [providerQuotasModule.config!.section]: providerQuotasModule.config!.spec }), services: env.services, stateDirectory: env.root, baseDirectory: env.root });
  start();
  assert.equal((await env.handlers.get('provider-quotas.snapshot')!({})).reloadRequired, false);
  await env.handlers.get('provider-quotas.configure')!({ enabledSources: ['glm', 'qoder'] });
  assert.equal((await env.handlers.get('provider-quotas.snapshot')!({})).reloadRequired, true);
  start();
  assert.equal((await env.handlers.get('provider-quotas.snapshot')!({})).reloadRequired, false);
});

test('usage.providerQuotas：配置 magpie 时注册额度来源，旧插件仍启用时跳过', () => {
  const okEnv = createFakeEnv({
    machineJson: {
      version: 1,
      modules: { 'usage.providerQuotas': true },
      providerQuotas: { sources: ['glm', 'magpie'] },
    },
  });
  const okHost = startModules([providerQuotasModule], {
    server: okEnv.server,
    instance: resolveInstance('main'),
    machine: okEnv.machine,
    services: okEnv.services,
    stateDirectory: okEnv.root,
    baseDirectory: okEnv.root,
  });
  assert.equal(okHost.status().modules[0]?.state, 'running');
  assert.deepEqual(okEnv.usageSources.map(s => s.id), ['glm', 'magpie']);

  const blockedEnv = createFakeEnv({
    machineJson: {
      version: 1,
      modules: { 'usage.providerQuotas': true },
      providerQuotas: { sources: ['magpie'] },
    },
    paseoConfigJson: {
      plugins: {
        'provider-quotas-usage-source': {
          source: 'directory',
          path: '/tmp/provider-quotas-usage-source',
          enabled: true,
        },
      },
    },
  });
  const blockedHost = startModules([providerQuotasModule], {
    server: blockedEnv.server,
    instance: resolveInstance('main'),
    machine: blockedEnv.machine,
    services: blockedEnv.services,
    stateDirectory: blockedEnv.root,
    baseDirectory: blockedEnv.root,
  });
  assert.deepEqual(blockedEnv.usageSources, []);
  assert.equal(blockedHost.status().modules[0]?.state, 'error');
});

test('magpie 账户发现：跳过已停用 Provider、支持派生 Provider 与默认 settings.json、拒绝非本机地址及按会话过滤', () => {
  const home = mkdtempSync(join(tmpdir(), 'ghsub-magpie-home-'));
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(
    join(home, '.claude', 'settings.json'),
    JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425' } }),
  );

  // 父级 claude 停用但派生 claude-magpie 启用时，仍应发现 claude-magpie，且不发现已停用的 claude。
  const providers = {
    claude: { enabled: false },
    'claude-magpie': {
      enabled: true,
      extends: 'claude',
      label: 'Claude · Magpie API 池',
      env: {
        CLAUDE_CONFIG_DIR: '/tmp/isolated-claude-magpie/.claude',
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:3425',
      },
    },
    'claude-remote': {
      enabled: true,
      extends: 'claude',
      env: { ANTHROPIC_BASE_URL: 'https://api.example.com' },
    },
  };

  const globalDiscovered = discoverMagpieAccounts({ kind: 'global' }, providers, home);
  assert.deepEqual(globalDiscovered.map(a => a.key), ['claude-magpie']);
  assert.equal(globalDiscovered[0]?.label, 'Claude · Magpie API 池');
  assert.equal(globalDiscovered[0]?.harness, 'Claude');
  assert.equal(globalDiscovered[0]?.provider, 'claude-magpie');
  assert.deepEqual(globalDiscovered[0]?.input, {
    providerId: 'claude-magpie',
    label: 'Claude · Magpie API 池',
    kind: 'claude',
    quotaUrl: 'http://127.0.0.1:3425/v1/magpie/quotas',
  });

  // 默认 claude 未停用时，从 <home>/.claude/settings.json 发现本地 Magpie。
  const defaultDiscovered = discoverMagpieAccounts({ kind: 'global' }, {}, home);
  assert.deepEqual(defaultDiscovered.map(a => a.key), ['claude']);
  assert.deepEqual(defaultDiscovered[0]?.input, {
    providerId: 'claude',
    label: 'claude',
    kind: 'claude',
    quotaUrl: 'http://127.0.0.1:3425/v1/magpie/quotas',
  });

  // 会话作用域只返回匹配的 provider，且会话覆盖了非本机地址时跳过。
  const sessionMatch = discoverMagpieAccounts(
    { kind: 'session', provider: 'claude-magpie', env: {} },
    providers,
    home,
  );
  assert.deepEqual(sessionMatch.map(a => a.key), ['claude-magpie']);

  const sessionOther = discoverMagpieAccounts(
    { kind: 'session', provider: 'other-provider', env: {} },
    providers,
    home,
  );
  assert.deepEqual(sessionOther, []);

  const sessionNonLocal = discoverMagpieAccounts(
    { kind: 'session', provider: 'claude-magpie', env: { ANTHROPIC_BASE_URL: 'https://api.example.com' } },
    providers,
    home,
  );
  assert.deepEqual(sessionNonLocal, []);

  // ~/.codex/config.toml 使用 Magpie /backend-api/codex 网关路径时，同样规范化到 /v1/magpie/quotas。
  mkdirSync(join(home, '.codex'), { recursive: true });
  writeFileSync(
    join(home, '.codex', 'config.toml'),
    'openai_base_url = "http://127.0.0.1:3425/backend-api/codex"\n',
  );
  const codexDiscovered = discoverMagpieAccounts({ kind: 'global' }, { claude: { enabled: false }, codex: {} }, home);
  assert.deepEqual(codexDiscovered.map(a => a.key), ['codex']);
  assert.deepEqual(codexDiscovered[0]?.input, {
    providerId: 'codex',
    label: 'codex',
    kind: 'codex',
    quotaUrl: 'http://127.0.0.1:3425/v1/magpie/quotas',
  });
});

test('magpie 额度查询：汇总多 Key 余额池、单 Key、归零、窗口型、无匹配及错误场景', async () => {
  const baseInput = {
    providerId: 'claude-magpie',
    label: 'Claude · Magpie API 池',
    kind: 'claude',
    quotaUrl: 'http://127.0.0.1:3425/v1/magpie/quotas',
  };

  // 1. 多 Key Anthropic 余额池 + 混杂其他上游行
  const poolReport = await fetchMagpieUsage(baseInput, {
    fetchImpl: (async () => new Response(JSON.stringify({
      data: [
        {
          provider: 'anthropic',
          name: 'Anthropic',
          kind: 'balance',
          user: 'pool-a@example.com',
          balance: '≈$100.00',
          readAt: '2026-12-01T06:00:00.000Z',
          last: true,
        },
        {
          provider: 'anthropic',
          name: 'Anthropic',
          kind: 'balance',
          user: 'pool-b@example.com',
          balance: '≈$99.99',
          readAt: '2026-12-01T06:01:00.000Z',
        },
        {
          provider: 'anthropic',
          name: 'Anthropic',
          kind: 'balance',
          user: 'pool-c@example.com',
          balance: '≈$99.99',
          readAt: '2026-12-01T05:59:00.000Z',
        },
        {
          provider: 'anthropic',
          name: 'Anthropic',
          kind: 'balance',
          user: 'pool-d@example.com',
          balance: '≈$99.99',
          readAt: '2026-12-01T05:58:00.000Z',
        },
        {
          provider: 'codex',
          name: 'Codex',
          kind: 'window',
          windows: [{ name: '7 days', remaining: 100 }],
        },
        {
          provider: 'grok',
          name: 'Grok',
          kind: 'window',
          windows: [{ name: '7 days', remaining: 46 }],
        },
        {
          provider: 'agy-cli',
          name: 'Antigravity',
          kind: 'window',
          windows: [{ name: 'Gemini · 7 days', remaining: 85 }],
        },
      ],
    }), { status: 200 })) as unknown as typeof fetch,
  });

  assert.equal(poolReport.status, 'available');
  assert.equal(poolReport.planLabel, '4 个上游 Key');
  assert.equal(poolReport.observedAt, '2026-12-01T06:01:00.000Z');
  assert.deepEqual(poolReport.windows, []);
  assert.deepEqual(poolReport.balances, [
    { id: 'pool_total', label: '池子总余额', remaining: 399.97, unit: 'usd', tone: 'ok' },
    { id: 'account_1', label: 'pool-a@example.com（当前）', remaining: 100, unit: 'usd', tone: 'ok' },
    { id: 'account_2', label: 'pool-b@example.com', remaining: 99.99, unit: 'usd', tone: 'ok' },
    { id: 'account_3', label: 'pool-c@example.com', remaining: 99.99, unit: 'usd', tone: 'ok' },
    { id: 'account_4', label: 'pool-d@example.com', remaining: 99.99, unit: 'usd', tone: 'ok' },
  ]);
  assert.deepEqual(poolReport.details, [
    { id: 'provider_id', label: 'Provider ID', value: 'claude-magpie' },
    { id: 'last_served', label: '最近路由', value: 'pool-a@example.com' },
  ]);

  // 2. 单 Key 不重复输出 pool_total，余额为 $0.00 时标为 danger
  const singleZero = await fetchMagpieUsage(baseInput, {
    fetchImpl: (async () => new Response(JSON.stringify({
      data: [
        { provider: 'anthropic', name: 'Anthropic', kind: 'balance', user: 'single@example.com', balance: '$0.00' },
      ],
    }), { status: 200 })) as unknown as typeof fetch,
  });
  assert.equal(singleZero.status, 'available');
  assert.deepEqual(singleZero.balances, [
    { id: 'account_1', label: 'single@example.com', remaining: 0, unit: 'usd', tone: 'danger' },
  ]);

  // 3. 窗口型上游（如 codex）：单账号取剩余最低窗口为 summary，跳过 total 与 text: true 行，并规范化 resetsAt
  const codexReport = await fetchMagpieUsage(
    { ...baseInput, providerId: 'codex-magpie', kind: 'codex' },
    {
      fetchImpl: (async () => new Response(JSON.stringify({
        data: [
          {
            provider: 'codex',
            name: 'Codex',
            kind: 'window',
            user: 'codex@example.com',
            windows: [
              { name: 'total', remaining: 50 },
              { name: '5 hours', used: 20, remaining: 80, resetsAt: '2026-12-08T10:00:00-08:00' },
              { name: '7 days', used: 65, remaining: 35, resetsAt: '2026-12-08T20:50:02-08:00' },
              { name: 'Image generation', used: 0, remaining: 100, text: true, display: 'Unknown' },
            ],
          },
        ],
      }), { status: 200 })) as unknown as typeof fetch,
    },
  );
  assert.equal(codexReport.status, 'available');
  assert.equal(codexReport.planLabel, '1 个上游账号');
  assert.equal(codexReport.windows.length, 2);
  assert.equal(codexReport.windows[0]?.summary, false);
  assert.equal(codexReport.windows[0]?.resetsAt, '2026-12-08T18:00:00.000Z');
  assert.equal(codexReport.windows[1]?.remainingPct, 35);
  assert.equal(codexReport.windows[1]?.summary, true);
  assert.equal(codexReport.windows[1]?.resetsAt, '2026-12-09T04:50:02.000Z');

  // 3b. 多账号窗口池（matched.length > 1）：跳过 text 行，取剩余最高窗口作为 summary
  const codexPoolReport = await fetchMagpieUsage(
    { ...baseInput, providerId: 'codex', kind: 'codex' },
    {
      fetchImpl: (async () => new Response(JSON.stringify({
        data: [
          {
            provider: 'codex',
            name: 'Codex',
            kind: 'subscription',
            user: 'pool-1@example.com',
            windows: [
              { name: '5 hours', used: 99, remaining: 1, resetsAt: '2026-12-02T01:50:05-08:00' },
              { name: 'Image generation', used: 0, remaining: 100, text: true },
            ],
          },
          {
            provider: 'codex',
            name: 'Codex',
            kind: 'subscription',
            user: 'pool-2@example.com',
            windows: [
              { name: '7 days', used: 0, remaining: 100, resetsAt: '2026-12-08T20:50:02-08:00' },
              { name: 'Image generation', used: 0, remaining: 100, text: true },
            ],
          },
        ],
      }), { status: 200 })) as unknown as typeof fetch,
    },
  );
  assert.equal(codexPoolReport.status, 'available');
  assert.equal(codexPoolReport.planLabel, '2 个上游账号');
  assert.equal(codexPoolReport.windows.length, 2);
  assert.equal(codexPoolReport.windows[0]?.summary, false);
  assert.equal(codexPoolReport.windows[1]?.summary, true);
  assert.equal(codexPoolReport.windows[1]?.remainingPct, 100);
  assert.equal(codexPoolReport.windows[1]?.resetsAt, '2026-12-09T04:50:02.000Z');

  // 4. 无匹配上游行 -> unavailable(no_quota)
  const emptyReport = await fetchMagpieUsage(baseInput, {
    fetchImpl: (async () => new Response(JSON.stringify({
      data: [{ provider: 'codex', kind: 'window', windows: [] }],
    }), { status: 200 })) as unknown as typeof fetch,
  });
  assert.deepEqual(emptyReport, {
    status: 'unavailable',
    problem: { kind: 'no_quota', detail: 'Magpie 未返回对应上游的额度信息' },
  });

  // 5. 错误处理：HTTP 500、网络异常、格式无效、非本机地址
  const httpErr = await fetchMagpieUsage(baseInput, {
    fetchImpl: (async () => new Response('fail', { status: 500 })) as unknown as typeof fetch,
  });
  assert.deepEqual(httpErr, { status: 'error', error: 'Magpie 额度接口返回 HTTP 500' });

  const netErr = await fetchMagpieUsage(baseInput, {
    fetchImpl: (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch,
  });
  assert.equal(netErr.status, 'error');

  const badJson = await fetchMagpieUsage(baseInput, {
    fetchImpl: (async () => new Response('{bad', { status: 200 })) as unknown as typeof fetch,
  });
  assert.deepEqual(badJson, { status: 'error', error: 'Magpie 额度接口返回格式无效' });

  const nonLoopback = await fetchMagpieUsage({ ...baseInput, quotaUrl: 'https://api.example.com/v1/magpie/quotas' });
  assert.deepEqual(nonLoopback, { status: 'error', error: 'Magpie 额度地址必须为本机回环地址' });
});
