import { measureTask } from '../../core/call-timing.ts';
import type { DaemonClient } from '@getpaseo/client/internal/daemon-client';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { MigrationWorker } from './worker.ts';
import { MigrationJournal } from './journal.ts';
import { recoverMigrations, pruneCooldown, clearReview } from './recovery.ts';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { onCapacityChange, capacityChanged } from './changes.ts';
import { createAuditWriter } from '../../notify/audit.ts';
import { migrate, triggerReason } from './migrate.ts';
import { daemonMigrationPort, providerSwitchPort } from './daemon-migration.ts';
import { reconcileSwitch } from './provider-switch.ts';
import { createNotifier } from '../dispatch-finalize/notifier.ts';
import { signature, shouldPublish, publicationKey, publicationAccount, type PublicationState } from './publisher.ts';
import { capacitySnapshot, capacityClearReview } from '../../../shared/capacity.ts';
import { capacityReplayInput, type CapacityReplay } from '../../../shared/capacity-replay.ts';
import { isMainInstance, type Module } from '../types.ts';
import { snapshot } from './snapshot.ts';
import type { Account } from './model.ts';
import { CapacitySamples } from './samples.ts';
import { CapacitySchema, CAPACITY_DEFAULT, type CapacityConfig } from './config.ts';

export { snapshot } from './snapshot.ts';

interface Snapshot {
  generatedAt: string;
  totalCanAdd: number;
  recommendedProvider: string | null;
  excluded: Array<{ provider: string; reason: string }>;
  accounts: Account[];
}

export function createCapacityModule(deps: { readSnapshot?: () => Promise<Snapshot>; notifier?: typeof createNotifier; migrationPort?: typeof daemonMigrationPort } = {}): Module<CapacityConfig> {
 return {
  id: 'capacity.mainSessions', label: '主会话容量', defaultEnabled: false, appliesTo: isMainInstance,
  config: { section: 'capacity', spec: { schema: CapacitySchema, fallback: CAPACITY_DEFAULT } },
  register(context) {
    const directory = join(context.stateDirectory, 'capacity');
    const statePath = join(directory, 'publication.json');
    const samples = new CapacitySamples(join(directory, 'samples'));
    const warned = new Map<string, string>();
    const warn = (message: string) => {
      const day = new Date().toISOString().slice(0, 10);
      if (warned.get(message) === day) return;
      warned.set(message, day);
      console.warn('[开发自动化·容量]', message);
    };
    let stopped = false;
    const abort = new AbortController();
    const migrationPath = join(directory, 'migration-cooldown.json');
    const audit = createAuditWriter(join(directory, 'migrations.jsonl'));
    let cooldown: Record<string, number> = {};
    const journal = new MigrationJournal(join(directory, 'migrations-state.json'));
    let migrationWorker: MigrationWorker | null = null;
    let state: PublicationState = null;
    let current: Promise<void> | null = null;
    let pending = false;
    let notifier: Awaited<ReturnType<typeof createNotifier>> | null = null;
    let recoveryReady = false;
    let journalLoaded = false;
    let cooldownLoaded = false;
    const clearing = new Set<string>();
    context.alert(() => notifier?.alert?.() ?? null);
    const readSnapshot = async (record = false, capture?: (input: CapacityReplay) => void) => {
      if (deps.readSnapshot) return deps.readSnapshot();
      const config = context.machine.section<{ sourceId: string }>('claudeAccounts');
      const { client } = await context.services.daemon.ready();
      const hosts = context.config.algorithm === 'legacy' ? undefined : await context.services.main?.readyHosts().catch(() => undefined);
      return snapshot(client, context.services.home, context.config, config.ok ? config.value.sourceId : 'claude-accounts',
        { hosts, hostsExpected: !!context.services.main, samples, record: record && !stopped, warn, capture });
    };
    context.server.handle(capacitySnapshot, () => readSnapshot());
    context.server.handle(capacityReplayInput, async () => {
      let input: CapacityReplay | undefined;
      await readSnapshot(false, value => { input = value; });
      if (!input) throw Error('容量输入不可用');
      return input;
    });
    context.server.handle(capacityClearReview, async ({ agentId }) => {
      await start;
      if (!recoveryReady) throw Error('迁移恢复尚未完成');
      if (clearing.has(agentId)) throw Error('正在解除待审');
      clearing.add(agentId);
      try {
        const { client } = await context.services.daemon.ready();
        const attempt = journal.get(agentId)?.switch;
        if (attempt) {
          const result = await providerSwitchPort(client, journal).inspect(agentId, attempt);
          if (result !== 'committed' && result !== 'missing') throw Error('请先核对派发结果或撤回排队切换');
        }
        return await clearReview(journal, agentId, async id => (await client.fetchAgent(id))?.agent ?? null, (id, labels) => client.updateAgent(id, { labels }));
      } finally { clearing.delete(agentId); }
    });
    const start = (async () => {
      try { state = JSON.parse(await readFile(statePath, 'utf8')); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
      notifier = await (deps.notifier ?? createNotifier)(context.machine, directory, { daemon: context.services.daemon, targetAlerts: context.services.main?.escalationTargets, subject: '容量和换号通知' });
      const { client } = await context.services.daemon.ready();
      const port = (deps.migrationPort ?? daemonMigrationPort)(client, context.config.migration.handoffTemplate, audit,
        (event, body) => notifier!.send(event, event === 'lb_exception' ? { autoResume: null, trigger: null, ...body } : body, `${event}:${body.oldAgentId}:${body.reason ?? ''}:${body.switchMessageId ?? (event === 'lb_exception' && ['interrupted', 'needs_review'].includes(String(body.reason)) ? 'recovery' : randomUUID())}`), abort.signal, journal);
      const recover = async () => {
        try {
          if (!journalLoaded) { await journal.load(); journalLoaded = true; }
          if (!cooldownLoaded) {
            try {
              const value: unknown = JSON.parse(await readFile(migrationPath, 'utf8'));
              if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('冷却记录格式无效');
              cooldown = value as Record<string, number>;
            } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
            cooldownLoaded = true;
          }
          const agents = []; let cursor: string | undefined;
          do {
            const page: Awaited<ReturnType<DaemonClient['fetchAgents']>> = await client.fetchAgents({ includeBackground: true, filter: { includeArchived: true }, page: { limit: 100, cursor } });
            agents.push(...page.entries.map(entry => entry.agent));
            if (!page.pageInfo.hasMore) break;
            if (!page.pageInfo.nextCursor || page.pageInfo.nextCursor === cursor) throw Error('会话列表不完整');
            cursor = page.pageInfo.nextCursor;
          } while (true);
          await recoverMigrations(journal, agents, port.update, port.notify, context.config.migration.mode === 'live', port.read);
          recoveryReady = true;
        } catch {
          recoveryReady = false;
          console.error('[开发自动化·容量] 迁移恢复失败，已暂停迁移；容量推送继续。');
          await audit({ result: 'recovery_failed' }).catch(() => {});
          await notifier!.send('lb_exception', { reason: 'recovery_failed', autoResume: null }, `lb_exception:recovery_failed:${Math.floor(Date.now() / 3600_000)}`).catch(() => {});
        }
      };
      const saveCooldown = async () => {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writeFile(`${migrationPath}.tmp`, JSON.stringify(cooldown), { mode: 0o600 });
        await rename(`${migrationPath}.tmp`, migrationPath);
      };
      migrationWorker = new MigrationWorker(async () => {
          if (!recoveryReady) await recover();
          if (!recoveryReady || stopped) return;
          const before = Object.keys(cooldown).length;
          cooldown = pruneCooldown(cooldown, Date.now());
          if (Object.keys(cooldown).length !== before) await saveCooldown();
          const mode = context.config.migration.mode;
          const switches = journal.entries().filter(([, entry]) => entry.state === 'in_progress' && entry.switch);
          if (mode === 'off' && !switches.length) return;
          const data = mode === 'off' ? null : await readSnapshot().catch(() => null);
          const accounts: Account[] = data?.accounts ?? [];
          for (const [id, record] of switches) {
            if (stopped) return;
            const result = await reconcileSwitch(port, journal, id, record, accounts, mode).catch(() => null);
            if (!result || result.kind === 'pending' || result.kind === 'review') continue;
            cooldown[id] = Date.now();
            await saveCooldown();
            if (result.kind === 'fallback') {
              const agent = await port.read(id);
              if (agent && mode === 'live') {
                const outcome = await migrate(port, agent, accounts, mode, Date.now(), result.reason);
                if (outcome === 'migrated') capacityChanged();
                else if (outcome === 'ineligible' || outcome === 'no_target') {
                  await port.notify('lb_exception', { oldAgentId: id, reason: result.reason, fallbackUnavailable: true });
                }
              }
            } else if (result.kind === 'completed') capacityChanged();
          }
          if (!data || mode === 'off') return;
          const candidates = accounts.filter(account => triggerReason(account, Date.now()))
            .flatMap(account => account.load.agentIds.map(id => ({
              id,
              stage: account.allocationAlgorithm === 'stage' ? account.stage?.sessions.find(session =>
                session.id === id && session.provider === account.provider && session.role === 'main')?.stage : undefined,
            })));
          const stagePriority = { heavy: 0, medium: 1, light: 2, idle: 3 };
          candidates.sort((a, b) => (stagePriority[a.stage ?? 'medium']) - (stagePriority[b.stage ?? 'medium']));
          for (const { id } of candidates) {
            if (stopped || cooldown[id] || journal.get(id)) continue;
            const agent = await port.read(id);
            if (!agent || agent.labels.role !== 'main' || !(agent.labels.need || agent.labels.issue)) continue;
            if (agent.archivedAt || agent.status === 'closed' || agent.labels['dsh.migration-successor']) continue;
            if (agent.labels['dsh.migration-state'] === 'needs_review') {
              await journal.review(id, 'needs_review');
              await port.notify('lb_exception', { oldAgentId: id, reason: 'needs_review' });
              continue;
            }
            const lease = agent.labels['dsh.migration-lease'];
            if (lease && !lease.startsWith('released:')) {
              await journal.review(id, 'interrupted');
              if (context.config.migration.mode === 'live') await port.update(id, { 'dsh.migration-state': 'needs_review' });
              await port.notify('lb_exception', { oldAgentId: id, reason: 'interrupted' });
              continue;
            }
            cooldown[id] = Date.now(); await saveCooldown();
            const result = await migrate(port, agent, data.accounts, mode);
            if (result === 'migrated') capacityChanged();
            if (result === 'lock_unverified') recoveryReady = false;
            return;
          }
      });
      const publish = () => {
        if (stopped) return;
        if (current) { pending = true; return; }
        current = measureTask('refresh-capacity', async () => {
          const data = await readSnapshot(true); const now = Date.now(); const next = signature(data.accounts, data.recommendedProvider);
          if (shouldPublish(state, next, now)) {
            await notifier!.send('capacity', {
              generatedAt: data.generatedAt, totalCanAdd: data.totalCanAdd, recommendedProvider: data.recommendedProvider,
              excluded: data.excluded, accounts: data.accounts.map(publicationAccount),
            }, publicationKey(next));
            state = { signature: next, sentAt: now };
            await mkdir(directory, { recursive: true, mode: 0o700 });
            await writeFile(`${statePath}.tmp`, JSON.stringify(state), { mode: 0o600 });
            await rename(`${statePath}.tmp`, statePath);
          }
          migrationWorker!.request();
        }).catch(() => {}).finally(() => { current = null; if (pending && !stopped) { pending = false; publish(); } });
      };
      const unsubscribe = onCapacityChange(publish);
      publish();
      const timer = setInterval(publish, 60_000); timer.unref?.();
      return () => { clearInterval(timer); unsubscribe(); };
    })();
    void start.catch(error => context.fail(error));
    return async () => { stopped = true; abort.abort(); const stop = await start.catch(() => null); stop?.(); await current; await migrationWorker?.stop(); await notifier?.stop(); };
  },
 };
}
export const capacityModule = createCapacityModule();
