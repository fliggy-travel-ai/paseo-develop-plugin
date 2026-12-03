import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { writeJsonFile } from '../server/core/provider-config.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PluginServerContext } from '@getpaseo/plugin/server';
import type { ProviderRegistration } from '@getpaseo/plugin/server/provider';
import { resolveInstance } from '../shared/instances.ts';
import { loadMachineConfig } from '../server/core/machine-config.ts';
import { startModules } from '../server/core/modules.ts';
import { SharedDaemon } from '../server/core/daemon.ts';
import {
  antigravityModule,
  registerAntigravityRpcs,
} from '../server/modules/providers-antigravity/index.ts';
import { createAntigravityProvider, ensureAcpCommand } from '../server/modules/providers-antigravity/provider.ts';
import { antigravityTransformer } from '../server/modules/providers-antigravity/acp/provider.ts';
import type { Services } from '../server/modules/types.ts';

test('ACP 把执行器错误回报为失败，并保留普通正文', () => {
  const turnEnd = antigravityTransformer.turnEnd!;
  const context = { stopReason: 'end_turn', lastAssistantMessage: '已开始。\n⚠ agent executor error: unavailable\n' };
  assert.deepEqual(turnEnd(context as Parameters<typeof turnEnd>[0]), {
    state: 'failed', error: { message: 'agent executor error: unavailable' },
  });
  assert.equal(turnEnd({ ...context, lastAssistantMessage: '正文引用 agent executor error: unavailable' } as Parameters<typeof turnEnd>[0]), null);
});

function createFakeEnv(options: {
  machineJson?: Record<string, unknown>;
  paseoConfigJson?: Record<string, unknown>;
  runningAgents?: Array<{ id: string; provider: string; status: string }>;
  patch?: (patch: unknown) => Promise<unknown>;
  neverConnect?: boolean;
}) {
  const root = mkdtempSync(join(tmpdir(), 'ghsub-agy-test-'));
  const machinePath = join(root, 'machine.json');
  if (options.machineJson) {
    writeFileSync(machinePath, JSON.stringify(options.machineJson, null, 2));
  }
  if (options.paseoConfigJson) {
    writeFileSync(join(root, 'config.json'), JSON.stringify(options.paseoConfigJson, null, 2));
  }

  const providers: ProviderRegistration[] = [];
  const handlers = new Map<string, (input: any, ctx?: any) => Promise<any>>();
  const reloadCalls: number[] = [];
  const server = {
    registerProvider(provider: ProviderRegistration) {
      providers.push(provider);
    },
    registerUsageSource() {},
    handle(contract: { name: string }, handler: (input: any, ctx?: any) => Promise<any>) {
      handlers.set(contract.name, handler);
    },
    addHook() {
      return () => {};
    },
  } as unknown as PluginServerContext;

  const daemon = new SharedDaemon(root, (async () => {
    if (options.neverConnect) await new Promise(() => {});
    return {
    paseo: {} as never,
    client: {
      patchDaemonConfig: async (patch: unknown) => (options.patch ? options.patch(patch) : { requestId: 'r', config: { providers: Object.fromEntries(Object.entries((patch as { providers: Record<string, unknown> }).providers)) } }),
      reloadDaemonConfig: async () => { reloadCalls.push(1); return { appliedPaths: ['agents.providers'], restartRequiredPaths: [] }; },
      fetchAgents: async () => ({
        entries: (options.runningAgents ?? []).map(agent => ({ agent })),
        pageInfo: { hasMore: false },
      }),
    } as never,
    approve: async () => {},
    respond: async () => {},
    async close() {},
    };
  }) as never);

  const services: Services = { home: root, daemon, main: null };
  const sections = {
    [antigravityModule.config!.section]: antigravityModule.config!.spec,
  };
  const machine = loadMachineConfig(machinePath, sections);

  return { root, machinePath, providers, handlers, server, services, machine, reloadCalls };
}

test('providers.antigravity：默认关闭时不注册 Provider', () => {
  const { providers, server, services, machine, root } = createFakeEnv({
    machineJson: {
      version: 1,
      antigravity: {
        accounts: [{ id: 'antigravity-cy517', label: 'Antigravity · 账号一' }],
      },
    },
  });
  const host = startModules([antigravityModule], {
    server,
    instance: resolveInstance('provider'),
    machine,
    services,
    stateDirectory: root,
    baseDirectory: root,
  });
  assert.equal(providers.length, 0);
  const status = host.status().modules.find(m => m.id === 'providers.antigravity');
  assert.equal(status?.state, 'off');
});

test('providers.antigravity：按配置注册多个账号，保持 antigravity-cy517 和 antigravity-beibeimao ID 不变', async () => {
  const { providers, server, services, machine, root } = createFakeEnv({
    machineJson: {
      version: 1,
      modules: { 'providers.antigravity': true },
      antigravity: {
        accounts: [
          {
            id: 'antigravity-cy517',
            label: 'Antigravity · 账号一',
            command: ['/usr/local/bin/agy-paseo'],
          },
          {
            providerId: 'antigravity-beibeimao',
            label: 'Antigravity · 账号二',
            command: ['/usr/local/bin/agy-paseo-2'],
          },
          {
            id: 'antigravity-disabled',
            label: 'Antigravity · 停用账号',
            enabled: false,
          },
        ],
      },
    },
  });

  const host = startModules([antigravityModule], {
    server,
    instance: resolveInstance('provider'),
    machine,
    services,
    stateDirectory: root,
    baseDirectory: root,
  });

  assert.equal(host.status().modules[0]?.state, 'running');
  assert.deepEqual(
    providers.map(p => ({ id: p.id, label: p.label, command: p.command, icon: p.icon })),
    [
      {
        id: 'antigravity-cy517',
        label: 'Antigravity · 账号一',
        command: ['/usr/local/bin/agy-paseo', 'acp', '--disable-telemetry'],
        icon: 'icons/antigravity.svg',
      },
      {
        id: 'antigravity-beibeimao',
        label: 'Antigravity · 账号二',
        command: ['/usr/local/bin/agy-paseo-2', 'acp', '--disable-telemetry'],
        icon: 'icons/antigravity.svg',
      },
    ],
  );

  const created = createAntigravityProvider({
    providerId: 'antigravity-cy517',
    label: 'Antigravity · 账号一',
  });
  assert.deepEqual(created.command, ['agy-paseo', 'acp', '--disable-telemetry']);
  const noLaunchStatus = await created.status!({ launch: undefined } as never);
  assert.equal(noLaunchStatus.available, false);
  assert.match((noLaunchStatus as { diagnostic?: string }).diagnostic ?? '', /Antigravity 1\.5\.1/);
});

test('providers.antigravity：旧插件仍启用时跳过对应账号并标记模块出错', () => {
  const { providers, server, services, machine, root } = createFakeEnv({
    machineJson: {
      version: 1,
      modules: { 'providers.antigravity': true },
      antigravity: {
        accounts: [
          { id: 'antigravity-cy517', label: 'Antigravity · 账号一' },
          { id: 'antigravity-beibeimao', label: 'Antigravity · 账号二' },
        ],
      },
    },
    paseoConfigJson: {
      plugins: {
        'antigravity-cy517-provider': { source: 'directory', path: '/tmp/p1', enabled: true },
        'antigravity-beibeimao-provider': { source: 'directory', path: '/tmp/p2', enabled: false },
      },
    },
  });

  const host = startModules([antigravityModule], {
    server,
    instance: resolveInstance('provider'),
    machine,
    services,
    stateDirectory: root,
    baseDirectory: root,
  });

  assert.deepEqual(providers.map(p => p.id), ['antigravity-beibeimao']);
  const modStatus = host.status().modules[0];
  assert.equal(modStatus?.state, 'error');
  assert.match(modStatus?.reason ?? '', /antigravity-cy517-provider/);
});

const baseMachine = {
  version: 1,
  modules: { 'providers.antigravity': true },
  antigravity: { accounts: [{ id: 'antigravity-cy517', label: 'Antigravity · 账号一', homeDir: '~/.agy-machine' }] },
};
const basePaseo = { agents: { providers: { 'antigravity-cy517': { enabled: true, label: 'Antigravity · 账号一', command: ['/usr/local/bin/agy-paseo'], env: { HOME: '~/.agy-1' } } } } };
const readMachine = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const backupsOf = (dir: string, name: string) => readdirSync(dir).filter(file => file.startsWith(`${name}.bak-`));

test('antigravity.snapshot：运行中会话数、账号列表；显示实际生效的 HOME（Paseo 配置优先于 machine.json）', async () => {
  const { handlers, server, services, machinePath } = createFakeEnv({
    machineJson: baseMachine, paseoConfigJson: basePaseo,
    runningAgents: [{ id: 'a1', provider: 'antigravity-cy517/gemini-3.8', status: 'running' }, { id: 'a2', provider: 'antigravity-beibeimao', status: 'idle' }, { id: 'a3', provider: 'codex', status: 'running' }],
  });
  registerAntigravityRpcs({ server, machinePath, services });
  await services.daemon.ready();
  const snapshot = await handlers.get('antigravity.snapshot')!({});
  assert.equal(snapshot.enabled, true);
  assert.equal(snapshot.runningSessionsCount, 1);
  assert.equal(snapshot.reloadRequired, false);
  assert.equal(snapshot.error, null);
  assert.deepEqual(snapshot.accounts, [{ providerId: 'antigravity-cy517', label: 'Antigravity · 账号一', enabled: true, homeDir: '~/.agy-1' }]);
});

test('antigravity.snapshot：守护进程没连上时不等待，运行中会话数按 0 返回', async () => {
  const { handlers, server, services, machinePath } = createFakeEnv({ machineJson: baseMachine, paseoConfigJson: basePaseo, neverConnect: true });
  registerAntigravityRpcs({ server, machinePath, services });
  const started = Date.now();
  const snapshot = await handlers.get('antigravity.snapshot')!({});
  assert.ok(Date.now() - started < 1500, `耗时 ${Date.now() - started}ms`);
  assert.equal(snapshot.runningSessionsCount, 0);
});

test('machine.json 里的账号 ID 必须符合 antigravity- 规则：antigravity、cloud-session、claude 等会重复注册的 ID 被拒绝，不注册任何 Provider', () => {
  for (const id of ['antigravity', 'cloud-session', 'claude', 'codex', 'Antigravity-x', 'antigravity-']) {
    const { providers, server, services, machine, root } = createFakeEnv({ machineJson: { version: 1, modules: { 'providers.antigravity': true }, antigravity: { accounts: [{ id, label: 'x' }] } } });
    const host = startModules([antigravityModule], { server, instance: resolveInstance('provider'), machine, services, stateDirectory: root, baseDirectory: root });
    assert.equal(host.status().modules[0]?.state, 'error', id);
    assert.deepEqual(providers, [], id);
  }
});

test('读不到 Paseo 的 config.json 时按旧插件仍启用处理：不注册账号，模块出错', () => {
  const { providers, server, services, machine, root } = createFakeEnv({ machineJson: baseMachine });
  writeFileSync(join(root, 'config.json'), '{坏');
  const host = startModules([antigravityModule], { server, instance: resolveInstance('provider'), machine, services, stateDirectory: root, baseDirectory: root });
  assert.deepEqual(providers, []);
  assert.equal(host.status().modules[0]?.state, 'error');
  assert.match(host.status().modules[0]?.reason ?? '', /config\.json 无法解析/);
});

test('account.add：机器配置或 Paseo 配置损坏时报错，什么都不写', async () => {
  for (const broken of ['machine', 'paseo'] as const) {
    const { root, machinePath, handlers, server, services } = createFakeEnv({ machineJson: baseMachine, paseoConfigJson: basePaseo });
    registerAntigravityRpcs({ server, machinePath, services });
    const target = broken === 'machine' ? machinePath : join(root, 'config.json');
    writeFileSync(target, '{坏');
    const other = broken === 'machine' ? join(root, 'config.json') : machinePath;
    const before = readFileSync(other, 'utf8');
    const result = await handlers.get('antigravity.account.add')!({ providerId: 'antigravity-new', label: 'Antigravity · 新' });
    assert.match(result.error, /无法解析/);
    assert.equal(readFileSync(target, 'utf8'), '{坏');
    assert.equal(readFileSync(other, 'utf8'), before);
  }
});

test('account.add：先备份两处配置，直接写 Paseo 配置（command/env/label）再写机器配置，提示需要重载；不用 config.patch', async () => {
  const patches: unknown[] = [];
  const { root, machinePath, handlers, server, services } = createFakeEnv({ machineJson: baseMachine, paseoConfigJson: basePaseo, patch: async p => { patches.push(p); return { config: {} }; } });
  registerAntigravityRpcs({ server, machinePath, services });
  const result = await handlers.get('antigravity.account.add')!({ providerId: 'antigravity-beibeimao', label: 'Antigravity · 账号二', homeDir: '~/.agy-2', proxy: 'http://127.0.0.1:7897' });
  assert.equal(result.error, null);
  assert.equal(result.reloadRequired, true);
  assert.deepEqual(result.accounts[1], { providerId: 'antigravity-beibeimao', label: 'Antigravity · 账号二', enabled: true, homeDir: '~/.agy-2' });
  assert.deepEqual(patches, []);
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'config.json'), 'utf8')).agents.providers['antigravity-beibeimao'], {
    enabled: true, label: 'Antigravity · 账号二', command: ['agy-paseo', 'acp', '--disable-telemetry'], env: { HOME: '~/.agy-2', HTTPS_PROXY: 'http://127.0.0.1:7897', HTTP_PROXY: 'http://127.0.0.1:7897' },
  });
  assert.equal(readMachine(machinePath).antigravity.accounts[1].providerId, 'antigravity-beibeimao');
  assert.equal(backupsOf(root, 'config.json').length, 1);
  assert.equal(backupsOf(root, 'machine.json').length, 1);
  const duplicate = await handlers.get('antigravity.account.add')!({ providerId: 'antigravity-beibeimao', label: '重复' });
  assert.match(duplicate.error, /已存在/);
  const invalid = handlers.get('antigravity.account.add');
  assert.ok(invalid);
});

test('account.add：第二处（机器配置）写入失败时，用备份恢复第一处（Paseo 配置）', async () => {
  const { root, machinePath, handlers, server, services } = createFakeEnv({ machineJson: baseMachine, paseoConfigJson: basePaseo });
  const before = readFileSync(join(root, 'config.json'), 'utf8');
  registerAntigravityRpcs({ server, machinePath, services, writeJson: (path, data) => { if (path === machinePath) throw new Error('磁盘已满'); writeJsonFile(path, data); } });
  const result = await handlers.get('antigravity.account.add')!({ providerId: 'antigravity-new', label: 'Antigravity · 新' });
  assert.match(result.error, /磁盘已满.*已恢复/);
  assert.equal(readFileSync(join(root, 'config.json'), 'utf8'), before);
  assert.equal(readMachine(machinePath).antigravity.accounts.length, 1);
});

test('account.toggle：先备份机器配置，只发 { providers: { [id]: { enabled } } } 并检查返回', async () => {
  const patches: unknown[] = [];
  const { root, machinePath, handlers, server, services } = createFakeEnv({ machineJson: baseMachine, paseoConfigJson: basePaseo, patch: async p => { patches.push(p); return { requestId: 'r', config: { providers: { 'antigravity-cy517': { enabled: false } } } }; } });
  registerAntigravityRpcs({ server, machinePath, services });
  const result = await handlers.get('antigravity.account.toggle')!({ providerId: 'antigravity-cy517', enabled: false });
  assert.deepEqual(patches, [{ providers: { 'antigravity-cy517': { enabled: false } } }]);
  assert.equal(result.error, null);
  assert.equal(result.accounts[0].enabled, false);
  assert.equal(result.reloadRequired, true);
  assert.equal(readMachine(machinePath).antigravity.accounts[0].enabled, false);
  assert.equal(backupsOf(root, 'machine.json').length, 1);
  assert.equal(JSON.parse(readFileSync(join(root, 'config.json'), 'utf8')).agents.providers['antigravity-cy517'].enabled, true, '不再直接改 Paseo 配置，由守护进程保存');
});

test('account.toggle：补丁失败或返回值与请求不符时，机器配置恢复原样并报错', async () => {
  for (const patch of [async () => { throw new Error('守护进程拒绝'); }, async () => ({ config: { providers: { 'antigravity-cy517': { enabled: true } } } }), async () => ({ config: {} })]) {
    const { machinePath, handlers, server, services } = createFakeEnv({ machineJson: baseMachine, paseoConfigJson: basePaseo, patch });
    const before = readFileSync(machinePath, 'utf8');
    registerAntigravityRpcs({ server, machinePath, services });
    const result = await handlers.get('antigravity.account.toggle')!({ providerId: 'antigravity-cy517', enabled: false });
    assert.match(result.error, /没有生效.*machine\.json 已恢复/);
    assert.equal(readFileSync(machinePath, 'utf8'), before);
    assert.equal(result.accounts[0].enabled, true);
  }
});

test('“需要重载”由实际注册情况推出：配置变化后为 true，重载（重新注册）后自动清除', async () => {
  const env = createFakeEnv({ machineJson: baseMachine, paseoConfigJson: basePaseo });
  const start = () => startModules([antigravityModule], { server: env.server, instance: resolveInstance('provider'), machine: loadMachineConfig(env.machinePath, { [antigravityModule.config!.section]: antigravityModule.config!.spec }), services: env.services, stateDirectory: env.root, baseDirectory: env.root });
  start();
  assert.equal((await env.handlers.get('antigravity.snapshot')!({})).reloadRequired, false);
  await env.handlers.get('antigravity.account.toggle')!({ providerId: 'antigravity-cy517', enabled: false });
  assert.equal((await env.handlers.get('antigravity.snapshot')!({})).reloadRequired, true);
  start();
  assert.equal((await env.handlers.get('antigravity.snapshot')!({})).reloadRequired, false);
});

test('ensureAcpCommand：旧 stream-json 命令补上 acp 参数，已是 ACP 形式的不动', () => {
  assert.deepEqual(ensureAcpCommand(['/usr/local/bin/agy-paseo']), ['/usr/local/bin/agy-paseo', 'acp', '--disable-telemetry']);
  assert.deepEqual(ensureAcpCommand(['/usr/local/bin/agy-paseo-cy517']), ['/usr/local/bin/agy-paseo-cy517', 'acp', '--disable-telemetry']);
  assert.deepEqual(ensureAcpCommand(['agy']), ['agy', 'acp', '--disable-telemetry']);
  assert.deepEqual(ensureAcpCommand(['/usr/local/bin/agy-paseo', 'acp', '--disable-telemetry']), ['/usr/local/bin/agy-paseo', 'acp', '--disable-telemetry']);
  assert.deepEqual(ensureAcpCommand(['agy', 'acp']), ['agy', 'acp']);
});

test('sessionOpen：兼容 0.15 stream-json 版的 { version:1, data:{ conversationId } } 持久化，旧会话可恢复', () => {
  const legacy = antigravityTransformer.sessionOpen!({
    persistence: { version: 1, data: { conversationId: 'conv-abc' } } as never,
    agentMetadata: {},
  });
  assert.equal(legacy?.sessionId, 'conv-abc');
  // ACP 原生持久化（data.sessionId）由 runAcpProvider 直接读取，transformer 返回 undefined 不覆盖。
  const native = antigravityTransformer.sessionOpen!({
    persistence: { data: { sessionId: 'native-1' } } as never,
    agentMetadata: {},
  });
  assert.equal(native?.sessionId, undefined);
  // 无法识别的持久化同样返回 undefined，按新会话打开。
  const fresh = antigravityTransformer.sessionOpen!({ persistence: undefined, agentMetadata: {} });
  assert.equal(fresh?.sessionId, undefined);
  // 旧格式缺少 conversationId 时不当作可恢复会话。
  const broken = antigravityTransformer.sessionOpen!({
    persistence: { version: 1, data: {} } as never,
    agentMetadata: {},
  });
  assert.equal(broken?.sessionId, undefined);
});

test('sessionOpen：agent 支持 antigravity.systemPrompt.append 时透传 systemPrompt 元数据', () => {
  const withPrompt = antigravityTransformer.sessionOpen!({
    persistence: undefined,
    systemPrompt: '保持中文回复',
    agentMetadata: { antigravity: { systemPrompt: { append: true } } },
  });
  assert.deepEqual(withPrompt?.metadata, { antigravity: { systemPrompt: { append: '保持中文回复' } } });
  const unsupported = antigravityTransformer.sessionOpen!({
    persistence: undefined,
    systemPrompt: '保持中文回复',
    agentMetadata: {},
  });
  assert.equal(unsupported?.metadata, undefined);
});

test('注册时把 Paseo 配置里旧 stream-json 形式的命令迁移为 ACP 形式（只写 command、备份、读回核对），并请求守护进程重载配置；重复注册不重写', async () => {
  const { root, providers, server, services, machine, handlers, reloadCalls } = createFakeEnv({
    machineJson: baseMachine,
    paseoConfigJson: {
      plugins: {},
      agents: { providers: { 'antigravity-cy517': { enabled: true, label: 'Antigravity · 账号一', command: ['/usr/local/bin/agy-paseo'], env: { HOME: '~/.agy-1' } } } },
    },
  });
  const start = () => startModules([antigravityModule], { server, instance: resolveInstance('provider'), machine: loadMachineConfig(machine.path, { [antigravityModule.config!.section]: antigravityModule.config!.spec }), services, stateDirectory: root, baseDirectory: root });
  const host0 = start();
  assert.equal(host0.status().modules[0]?.state, 'running');
  // 迁移在注册后异步请求守护进程重载配置（agents.providers 热重载，无需重启）。
  await services.daemon.ready();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reloadCalls.length, 1);
  const snapshot = await handlers.get('antigravity.snapshot')!({});
  assert.equal(snapshot.error, null, '迁移成功不进错误提示');
  const afterFirst = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8'));
  assert.deepEqual(afterFirst.agents.providers['antigravity-cy517'].command, ['/usr/local/bin/agy-paseo', 'acp', '--disable-telemetry']);
  assert.equal(afterFirst.agents.providers['antigravity-cy517'].env.HOME, '~/.agy-1', '条目其余键保留');
  assert.equal(afterFirst.agents.providers['antigravity-cy517'].enabled, true);
  assert.equal(backupsOf(root, 'config.json').length, 1, '迁移前有备份');
  assert.deepEqual(providers.map(p => p.command), [['/usr/local/bin/agy-paseo', 'acp', '--disable-telemetry']]);
  // 第二次注册（重载）不再改动：命令已是 ACP 形式，无新备份、无新的重载请求。
  start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(backupsOf(root, 'config.json').length, 1);
  assert.equal(reloadCalls.length, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'config.json'), 'utf8')).agents.providers['antigravity-cy517'].command, ['/usr/local/bin/agy-paseo', 'acp', '--disable-telemetry']);
});

test('注册时迁移失败（config.json 目录不可写）不注册该账号，模块报错', () => {
  const { root, server, services, machine, providers } = createFakeEnv({
    machineJson: baseMachine,
    paseoConfigJson: basePaseo,
  });
  chmodSync(root, 0o500);
  try {
    const host = startModules([antigravityModule], { server, instance: resolveInstance('provider'), machine: loadMachineConfig(machine.path, { [antigravityModule.config!.section]: antigravityModule.config!.spec }), services, stateDirectory: root, baseDirectory: root });
    assert.equal(host.status().modules[0]?.state, 'error');
    assert.match(host.status().modules[0]?.reason ?? '', /迁移为 ACP 形式/);
    assert.deepEqual(providers, []);
  } finally {
    chmodSync(root, 0o700);
  }
});

test('0.18 同步：status 校验 agy 版本并报告 SSH 登录来源（隔离环境与低版本拦截）', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'ghsub-agy-ver-'));
  const stubPath = join(tempDir, 'agy-stub');
  writeFileSync(stubPath, '#!/bin/sh\necho "1.5.20"\n', 'utf8');
  chmodSync(stubPath, 0o755);

  const created = createAntigravityProvider({
    providerId: 'antigravity-cy517',
    label: 'Antigravity · 账号一',
    command: [stubPath, 'acp', '--disable-telemetry'],
  });
  const okWithSsh = await created.status!({
    launch: { command: stubPath, args: ['acp', '--disable-telemetry'], env: { SSH_CONNECTION: '127.0.0.1 1 127.0.0.1 22' }, resolved: true },
  } as never);
  assert.equal(okWithSsh.available, true);
  assert.match((okWithSsh as { diagnostic?: string }).diagnostic ?? '', /SSH session: yes \(SSH_CONNECTION\)/);

  const okWithoutSsh = await created.status!({
    launch: { command: stubPath, args: ['acp', '--disable-telemetry'], env: {}, resolved: true },
  } as never);
  assert.equal(okWithoutSsh.available, true);
  assert.match((okWithoutSsh as { diagnostic?: string }).diagnostic ?? '', /SSH session: no/);

  const oldStub = join(tempDir, 'agy-old');
  writeFileSync(oldStub, '#!/bin/sh\necho "1.5.0"\n', 'utf8');
  chmodSync(oldStub, 0o755);
  const tooOld = await created.status!({
    launch: { command: oldStub, args: ['acp'], env: {}, resolved: true },
  } as never);
  assert.equal(tooOld.available, false);
  assert.match((tooOld as { diagnostic?: string }).diagnostic ?? '', /older than 1\.5\.1/);
});
