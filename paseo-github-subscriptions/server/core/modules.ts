import { AsyncLocalStorage } from 'node:async_hooks';
import type { PluginServerContext } from '@getpaseo/plugin/server';
import type { ResolvedInstance } from '../../shared/instances.ts';
import { modulesStatus, type ModulesSnapshot, type ModuleStatus } from '../../shared/modules.ts';
import type { LoadedMachineConfig, SectionSpec } from './machine-config.ts';
import { CallTiming, moduleTiming } from './call-timing.ts';

/**
 * 模块框架。
 *
 * Paseo 0.15 的约束：contribute 中同步抛错会让整个实例启动失败；未捕获的异步错误会让插件进程退出，
 * Paseo 不会自动重启。所以：
 * - 每个模块的注册单独捕获错误，失败只停这个模块；
 * - 进程级监听 unhandledRejection 和 uncaughtException，按模块记录，不让进程退出；
 * - 模块注册的处理函数、钩子和 Provider 回调都在该模块的异步上下文中运行，错误可以归属到模块。
 */
export type Cleanup = () => void | Promise<void>;

export interface ModuleContext<Config, Services> {
  readonly id: string;
  /** 本模块专用的服务端上下文，回调在模块上下文中运行。 */
  readonly server: PluginServerContext;
  readonly instance: ResolvedInstance;
  /** 本模块登记的机器配置区块（解析后），没有登记时为 undefined。 */
  readonly config: Config;
  readonly machine: LoadedMachineConfig;
  readonly services: Services;
  /** 按实例角色区分的状态目录。 */
  readonly stateDirectory: string;
  /** 插件主状态目录（machine.json 所在目录）。 */
  readonly baseDirectory: string;
  /** 运行中出错时调用，状态改为出错。 */
  fail(error: unknown): void;
  /**
   * 登记模块的告警来源，例如对外通知连续投递失败。modules.status 每次读取时调用它，
   * 只在模块运行时返回告警；模块关闭或出错时不返回，告警跟随模块开关。
   */
  alert(read: () => string | null): void;
}

export interface ModuleDefinition<Config, Services> {
  /** 也是 machine.json 中 modules 的键。 */
  readonly id: string;
  readonly label: string;
  readonly defaultEnabled: boolean;
  /** 始终开启的内置功能（如心跳），即使配置写 false 也按开启处理。 */
  readonly alwaysEnabled?: boolean;
  appliesTo(instance: ResolvedInstance): boolean;
  readonly config?: { readonly section: string; readonly spec: SectionSpec<Config> };
  /** 自定义脱敏；默认用 summarizeError。 */
  redact?(error: unknown): string;
  /** 只列出 Paseo 用 emit 分发且不消费返回值的观测钩子。 */
  readonly backgroundHooks?: readonly Parameters<PluginServerContext['addHook']>[0][];
  register(context: ModuleContext<Config, Services>): void | Cleanup;
}

interface ProcessLike {
  on(event: 'unhandledRejection' | 'uncaughtException', listener: (error: unknown) => void): unknown;
  off(event: 'unhandledRejection' | 'uncaughtException', listener: (error: unknown) => void): unknown;
}

export interface StartOptions<Services> {
  readonly server: PluginServerContext;
  readonly instance: ResolvedInstance;
  readonly machine: LoadedMachineConfig;
  readonly services: Services;
  readonly stateDirectory: string;
  readonly baseDirectory: string;
  readonly log?: (line: string) => void;
  readonly process?: ProcessLike;
  readonly now?: () => Date;
}

export interface ModuleHost {
  status(): ModulesSnapshot;
  /** 当前异步上下文所属的模块 ID。 */
  currentModule(): string | null;
  runInModule<T>(id: string, operation: () => T): T;
  dispose(): Promise<void>;
}

const SECRET_PATTERNS: RegExp[] = [
  /Bearer\s+\S+/gi,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bsk-[A-Za-z0-9-_]{16,}/g,
  /\b[a-f0-9]{48,}\b/gi,
];

/** 一行错误摘要：去掉令牌、Bearer、URL 查询和片段，最长 300 字符。 */
export function summarizeError(error: unknown): string {
  let text = error instanceof Error ? error.message : typeof error === 'string' ? error : '未知错误';
  for (const pattern of SECRET_PATTERNS) text = text.replace(pattern, '[已隐藏]');
  text = text.replace(/(https?:\/\/[^\s?#]+)[?#]\S*/g, '$1?[已隐藏]').replace(/[\r\n]+/g, ' ').trim();
  return text.length > 300 ? `${text.slice(0, 299)}…` : text || '未知错误';
}

interface Entry { id: string; label: string; state: ModuleStatus['state']; reason?: string; lastUncaught?: { at: string; summary: string }; alert?: () => string | null; redact: (error: unknown) => string; cleanup?: Cleanup; timing: CallTiming }

/** 运行中模块的告警。读取出错时不返回告警，只写日志，不影响 modules.status。 */
function readAlert(entry: Entry, log: (line: string) => void): string | null {
  if (entry.state !== 'running' || !entry.alert) return null;
  try { return entry.alert() || null; }
  catch (error) { log(`${entry.label}读取告警失败：${entry.redact(error)}`); return null; }
}

export function startModules<Services>(definitions: readonly ModuleDefinition<any, Services>[], options: StartOptions<Services>): ModuleHost {
  const storage = new AsyncLocalStorage<{ moduleId: string }>();
  const log = options.log ?? (line => console.error(line));
  const now = options.now ?? (() => new Date());
  const proc: ProcessLike = options.process ?? process;
  const entries: Entry[] = [];
  const byId = new Map<string, Entry>();
  const currentModule = () => storage.getStore()?.moduleId ?? null;
  const runInModule = <T>(id: string, operation: () => T): T => storage.run({ moduleId: id }, () => {
    const entry = byId.get(id);
    return entry ? moduleTiming.run(entry.timing, operation) : operation();
  });
  const observers = new Set<Promise<unknown>>();
  let stopping = false;

  const onUncaught = (kind: string) => (error: unknown) => {
    const entry = byId.get(currentModule() ?? '');
    const summary = (entry?.redact ?? summarizeError)(error);
    if (entry) entry.lastUncaught = { at: now().toISOString(), summary };
    log(`[开发自动化] ${entry?.label ?? '未知模块'} ${kind}：${summary}`);
  };
  const onRejection = onUncaught('未捕获的异步错误');
  const onException = onUncaught('未捕获的异常');
  proc.on('unhandledRejection', onRejection);
  proc.on('uncaughtException', onException);

  const snapshot = (): ModulesSnapshot => ({
    instance: { role: options.instance.role, legacy: options.instance.legacy },
    config: { path: options.machine.path, source: options.machine.source, errors: [...options.machine.errors] },
    modules: entries.map(entry => {
      const { id, label, state, reason, lastUncaught } = entry;
      const alert = readAlert(entry, log);
      const lastSlowCall = entry.timing.lastSlowCall;
      return { id, label, state, ...(reason ? { reason } : {}), ...(lastUncaught ? { lastUncaught } : {}), ...(alert ? { alert } : {}), ...(lastSlowCall ? { lastSlowCall } : {}) };
    }),
  });
  options.server.handle(modulesStatus, async () => snapshot());

  let disposed: Promise<void> | null = null;
  const host: ModuleHost = {
    status: snapshot,
    currentModule,
    runInModule,
    dispose() {
      disposed ??= (async () => {
        stopping = true;
        for (const entry of [...entries].reverse()) {
          if (!entry.cleanup) continue;
          try { await runInModule(entry.id, entry.cleanup); }
          catch (error) { log(`${entry.label}清理失败：${entry.redact(error)}`); }
        }
        await Promise.allSettled(observers);
        proc.off('unhandledRejection', onRejection);
        proc.off('uncaughtException', onException);
      })();
      return disposed;
    },
  };
  const mainSvc = (options.services as { main?: { host?: ModuleHost | null } } | undefined)?.main;
  if (mainSvc) mainSvc.host = host;

  for (const definition of definitions) {
    if (!definition.appliesTo(options.instance)) continue;
    const timing = new CallTiming(call => log(`[开发自动化] ${definition.id} 慢${call.kind === 'hook' ? '钩子' : '任务'} ${call.name} ${call.durationMs}ms`), now);
    const entry: Entry = { id: definition.id, label: definition.label, state: 'off', timing, redact: error => definition.redact ? definition.redact(error) : summarizeError(error) };
    entries.push(entry);
    byId.set(entry.id, entry);
    const switched = options.machine.modules[definition.id];
    if (!definition.alwaysEnabled) {
      if (switched === false) { entry.reason = 'machine.json 中已关闭'; continue; }
      if (switched === undefined && !definition.defaultEnabled) { entry.reason = '默认关闭，在 machine.json 的 modules 中打开'; continue; }
    }
    let config: unknown;
    if (definition.config) {
      const section = options.machine.section(definition.config.section);
      if (!section.ok) { entry.state = 'error'; entry.reason = section.error; continue; }
      config = section.value;
    }
    const observeHook = (name: string, operation: () => unknown) => {
      if (stopping) return;
      const work = new Promise<void>(resolve => { setImmediate(resolve); })
        .then(() => {
          if (!stopping) return runInModule(entry.id, () => timing.run('hook', name, operation));
        })
        .catch(error => log(`[开发自动化] ${entry.id} ${name} 处理失败：${entry.redact(error)}`))
        .finally(() => observers.delete(work));
      observers.add(work);
    };
    try {
      const cleanup = runInModule(definition.id, () => definition.register({
        id: definition.id,
        server: scopedServer(options.server, operation => runInModule(definition.id, operation), timing, observeHook, new Set(definition.backgroundHooks)),
        instance: options.instance, config, machine: options.machine, services: options.services,
        stateDirectory: options.stateDirectory, baseDirectory: options.baseDirectory,
        fail: error => { entry.state = 'error'; entry.reason = entry.redact(error); },
        alert: read => { entry.alert = read; },
      }));
      if (typeof cleanup === 'function') entry.cleanup = cleanup;
      if (entry.state === 'off') entry.state = 'running';
    } catch (error) {
      entry.state = 'error';
      entry.reason = entry.redact(error);
      log(`${definition.label}注册失败：${entry.reason}`);
    }
  }

  return host;
}

type Wrap = <T>(operation: () => T) => T;

/** 包一层服务端上下文，使回调在模块上下文中运行。 */
function scopedServer(server: PluginServerContext, wrap: Wrap, timing: CallTiming, observe: (name: string, operation: () => unknown) => void, background: ReadonlySet<string>): PluginServerContext {
  const callback = <F extends (...args: never[]) => unknown>(fn: F): F => ((...args: Parameters<F>) => wrap(() => fn(...args))) as F;
  const hook = (name: string, fn: (...args: never[]) => unknown) =>
    (...args: never[]) => background.has(name)
      ? observe(name, () => fn(...args))
      : wrap(() => timing.run('hook', name, () => fn(...args)));
  const scoped: Partial<PluginServerContext> = {
    // 0.17 起 handle 有 RPC 和订阅两个重载，联合签名无法直接转发，按目标上下文的原签名整体强转。
    handle: ((contract: never, handler: never) => server.handle(contract, callback(handler))) as PluginServerContext['handle'],
    addHook: ((name: never, handler: never) => server.addHook(name, hook(name, handler) as never)) as PluginServerContext['addHook'],
    on: ((name: never, handler: never) => server.on(name, hook(name, handler) as never)) as PluginServerContext['on'],
    before: ((name: never, handler: never) => server.before(name, hook(name, handler) as never)) as PluginServerContext['before'],
    registerProvider: provider => {
      const wrapped = { ...provider } as Record<string, unknown>;
      for (const key of ['connect', 'status', 'getCatalogCacheKey'] as const) {
        const value = wrapped[key];
        if (typeof value === 'function') wrapped[key] = callback(value.bind(provider) as (...args: never[]) => unknown);
      }
      server.registerProvider(wrapped as unknown as typeof provider);
    },
    registerUsageSource: source => {
      const wrapped = { ...source } as Record<string, unknown>;
      for (const key of ['discover', 'fetch'] as const) {
        const value = wrapped[key];
        if (typeof value === 'function') wrapped[key] = callback(value.bind(source) as (...args: never[]) => unknown);
      }
      server.registerUsageSource(wrapped as unknown as typeof source);
    },
    registerSettings: definition => server.registerSettings(definition),
  };
  // 原上下文没有的方法保持缺失，调用方用可选链判断。
  for (const key of Object.keys(scoped) as (keyof PluginServerContext)[]) {
    if (typeof (server as unknown as Record<string, unknown>)[key] !== 'function') delete scoped[key];
  }
  return scoped as PluginServerContext;
}
