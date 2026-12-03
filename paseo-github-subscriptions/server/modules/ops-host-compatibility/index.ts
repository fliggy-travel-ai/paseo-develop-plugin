import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { measureTask } from '../../core/call-timing.ts';
import { deadline } from '../../core/hosts.ts';
import { summarizeError } from '../../core/modules.ts';
import { createSettingsStore } from '../../core/settings-store.ts';
import { createNotifier } from '../dispatch-finalize/notifier.ts';
import { isMainInstance, type Module } from '../types.ts';

const StateSchema = z.strictObject({
  version: z.string(),
  previousVersion: z.string(),
  sdkVersion: z.string(),
  key: z.string(),
  warned: z.boolean(),
}).partial();
const EMPTY_STATE = { version: '', previousVersion: '', sdkVersion: '', key: '', warned: false };
// Paseo 的打包入口不能导入根 package.json。测试核对三个 SDK 依赖与此常量同步。
export const BUILD_SDK_VERSION = '0.19.0';
const POLL_MS = 60 * 60_000;

export function sawProtocolFailure(logs: readonly { timestamp: string; message: string }[], since: number): boolean {
  return logs.some(line => Date.parse(line.timestamp) >= since
    && /\b(?:Message validation failed|Response validation failed for)\b/i.test(line.message));
}

export function compatibilityObservation(
  state: typeof EMPTY_STATE, hostVersion: string, sdkVersion: string, protocolFailure: boolean,
) {
  const changed = state.version !== hostVersion || state.sdkVersion !== sdkVersion;
  const next = changed ? {
    version: hostVersion,
    previousVersion: state.version || sdkVersion,
    sdkVersion,
    key: `host-compatibility:${randomUUID()}`,
    warned: false,
  } : state;
  const alert = !next.warned && (hostVersion !== sdkVersion || protocolFailure);
  return { next, alert };
}

/** 每台主机的主实例巡检本机。用握手版本和守护进程的插件日志，不读应用或 CLI 版本。 */
export const hostCompatibilityModule: Module = {
  id: 'ops.hostCompatibility',
  label: '宿主 Paseo 兼容性',
  defaultEnabled: true,
  appliesTo: isMainInstance,
  register(context) {
    const directory = join(context.stateDirectory, 'host-compatibility');
    const store = createSettingsStore(join(directory, 'observation.json'), StateSchema, EMPTY_STATE);
    const invalid = store.error();
    if (invalid) { context.fail(invalid); return; }

    const startedAt = Date.now();
    const log = (line: string) => console.warn(`[开发自动化·宿主 Paseo 兼容性] ${line}`);
    const machineName = context.machine.machine ?? hostname();
    const notifier = createNotifier(context.machine, directory, { daemon: context.services.daemon, targetAlerts: context.services.main?.escalationTargets, subject: '宿主兼容性通知', log });
    void notifier.catch(error => context.fail(error));
    let stopped = false;
    let pending: Promise<void> | null = null;
    let readError: string | null = null;
    let lastVersionCheck = startedAt;
    context.alert(() => readError);
    void notifier.then(outbox => {
      if (!stopped) context.alert(() => outbox.alert() ?? readError);
    }, () => {});

    const check = async () => {
      const outbox = await notifier;
      const { client } = await context.services.daemon.ready();
      if (stopped) return;
      const version = client.getLastServerInfoMessage()?.version;
      if (!client.isConnected || !version) throw new Error('握手未返回本机守护进程版本');
      const known = store.read();
      const logs = await deadline(client.getPluginLogs('github-subscriptions'), 8_000).then(
        entries => { readError = null; return entries; },
        () => { readError = '读取本机插件日志失败，下次巡检重试'; log(readError); return []; },
      );
      if (stopped || !client.isConnected || client.getLastServerInfoMessage()?.version !== version) return;
      const protocolFailure = sawProtocolFailure(logs, known.version && known.version !== version ? lastVersionCheck : startedAt);
      lastVersionCheck = Date.now();
      const { next, alert } = compatibilityObservation(known, version, BUILD_SDK_VERSION, protocolFailure);
      if (next !== known) store.update(next);
      if (!alert) return;
      await outbox.send('host_compatibility', {
        machine: machineName, previousVersion: next.previousVersion, hostVersion: version, sdkVersion: BUILD_SDK_VERSION, protocolFailure,
      }, next.key);
      if (!stopped) store.update({ warned: true });
    };
    const tick = () => {
      if (stopped || pending) return;
      pending = measureTask('check-host-compatibility', check).catch(error => {
        if (!stopped) { readError = summarizeError(error); log(readError); }
      }).finally(() => { pending = null; });
    };
    const timer = setInterval(tick, POLL_MS);
    timer.unref();
    tick();
    return async () => {
      stopped = true;
      clearInterval(timer);
      await (await notifier.catch(() => null))?.stop();
      await pending;
    };
  },
};
