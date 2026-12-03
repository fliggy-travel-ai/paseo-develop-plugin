import { measureTask } from '../../core/call-timing.ts';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { questionSummary } from '../../notify/protocol.ts';
import { atomicWrite } from '../../storage.ts';
import { channelOpener, pickTarget } from '../answer-escalation/agent-channel.ts';
import type { EscalationSection, EscalationTarget } from '../answer-escalation/config.ts';
import { postNotice, webhookCredentials } from '../answer-escalation/webhook.ts';
import { isMainInstance, type Context, type Module } from '../types.ts';
import { appendSample, confirmed, pairKey, readSample, WINDOW_MS, type Sample } from './detect.ts';
import { ArchivedWakeAlerts } from './archived.ts';
import { lowerPriority, watchPair, withdrawalCandidate } from './queue.ts';

const ID = 'ops.finishLoop';
const MAX_PENDING = 64;
const WINDOW_SWEEP_MS = 30_000;
const IncidentSchema = z.object({
  id: z.uuid(),
  agents: z.tuple([z.string().min(1), z.string().min(1)]),
  firstAt: z.number().finite(),
  lastAt: z.number().finite(),
  trips: z.number().int().positive(),
  delivery: z.enum(['started', 'queued', 'target-missing', 'target-in-loop', 'unknown', 'unavailable',
    'webhook-accepted', 'webhook-unavailable', 'webhook-unconfirmed']),
  withdrawal: z.enum(['started', 'withdrawn', 'already_dispatching', 'not_found', 'unknown']).optional(),
});
type Incident = z.infer<typeof IncidentSchema>;
const StateSchema = z.object({ incidents: z.array(IncidentSchema) });

async function readIncidents(path: string) {
  try { return StateSchema.parse(JSON.parse(await readFile(path, 'utf8'))).incidents; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw Error('完成通知空转记录读不到或已损坏');
  }
}

function alertLine(incident: Incident) {
  const seconds = Math.max(1, Math.ceil((incident.lastAt - incident.firstAt) / 1000));
  const [left, right] = incident.agents.map(id => id.slice(0, 8));
  return `【升级通知】完成通知空转 · 会话 ${left} ↔ ${right} · 来回 ${incident.trips} 轮 · 持续 ${seconds} 秒 · 请核对双方并人工处理空转，后续转达关闭完成订阅`;
}

async function deliverToChief(context: Context, target: EscalationTarget, incident: Pick<Incident, 'id'> & { agents: readonly string[] }, line: string, localServerId: string, signal: AbortSignal) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  const open = channelOpener(() => context.services.daemon.ready(), deadline);
  let host;
  try { host = await open(target.serverId); }
  catch { return 'unavailable'; }
  try {
    const workspaces = await host.workspaces();
    const agents = await host.agents(target.agentLabels);
    const local = !target.serverId || target.serverId === localServerId;
    const eligible = local ? agents.filter(agent => !incident.agents.includes(agent.id)) : agents;
    const chief = pickTarget(target, workspaces, eligible);
    if (!chief) return local && pickTarget(target, workspaces, agents) ? 'target-in-loop' : 'target-missing';
    if (deadline.aborted) return 'unavailable';
    try { await host.send(chief.id, line, incident.id); }
    catch { return 'unknown'; }
    return 'queued';
  } catch {
    return 'unavailable';
  } finally {
    await host.close?.().catch(() => {});
  }
}

async function deliver(context: Context, incident: Incident, localServerId: string, signal: AbortSignal): Promise<Incident['delivery']> {
  const section = context.machine.section<EscalationSection>('escalation');
  if (!section.ok) return 'unavailable';
  const line = alertLine(incident);
  const chief = await deliverToChief(context, section.value.target, incident, line, localServerId, signal);
  // 已提交或结果未知时保留原回执，避免两条通道都唤醒用户。
  if (chief === 'queued' || chief === 'unknown' || signal.aborted) return chief;
  let credentials;
  try { credentials = await webhookCredentials(section.value.webhook); }
  catch { return 'webhook-unavailable'; }
  if (signal.aborted) return chief;
  try {
    await postNotice({
      id: incident.id, key: incident.id, event: 'error', agentId: '',
      hostId: localServerId, machine: context.machine.machine ?? 'local',
      workspaceId: null, title: null, provider: null, permissionId: null,
      firstSeenAt: new Date(incident.firstAt).toISOString(), answeredBy: null, provenance: 'recorded',
      questionSummary: questionSummary(null), needsUser: true, wake: 'immediate',
      coalesceWindowSeconds: 0, at: incident.lastAt,
      data: { outcome: { kind: 'failed', error: { message: line } } },
    }, credentials, signal);
    return 'webhook-accepted';
  } catch {
    return 'webhook-unconfirmed';
  }
}

const DELIVERY_STATUS: Record<Incident['delivery'], string> = {
  started: '发送结果待确认',
  queued: '已提交幕僚长队列',
  'target-missing': '找不到幕僚长会话',
  'target-in-loop': '幕僚长会话在空转中，已保留控制台告警',
  unknown: '幕僚长通知结果未知',
  unavailable: '幕僚长通道不可用',
  'webhook-accepted': '升级通知 Webhook 已接受告警',
  'webhook-unavailable': '升级通知 Webhook 凭据不可用，已保留控制台告警',
  'webhook-unconfirmed': '升级通知 Webhook 未确认送达，已保留控制台告警',
};
const WITHDRAWAL_STATUS: Record<NonNullable<Incident['withdrawal']>, string> = {
  started: '撤回结果待确认',
  withdrawn: '已撤回一条排队完成通知',
  already_dispatching: '通知已开始派发',
  not_found: '队列中已无该通知',
  unknown: '撤回结果未知',
};

export const finishLoopModule: Module = {
  id: ID,
  label: '完成通知空转',
  defaultEnabled: true,
  backgroundHooks: ['agent.turn.after'],
  appliesTo: isMainInstance,
  register(context) {
    const directory = join(context.stateDirectory, 'finish-loop');
    const path = join(directory, 'incidents.json');
    const controller = new AbortController();
    const { signal } = controller;
    const series = new Map<string, readonly Sample[]>();
    const incidents = new Map<string, Incident>();
    const watches = new Map<string, ReturnType<typeof watchPair>>();
    const seenTurns = new Map<string, string>();
    let serial = Promise.resolve();
    let pending = 0;
    let failed = false;
    let needsSave = false;
    const loaded = readIncidents(path);
    const failedRead = (error: unknown) => {
      if (failed || signal.aborted) return;
      failed = true;
      context.fail(error);
    };
    const archived = new ArchivedWakeAlerts(join(directory, 'archived-wake-alerts.json'), signal, {
      log: line => console.info(`[开发自动化] ${ID} ${line}`),
      notify: async (id, recipient, serverId) => {
        const section = context.machine.section<EscalationSection>('escalation');
        if (!section.ok) return 'unavailable';
        const line = `【升级通知】已归档会话被完成通知唤醒 · 会话 ${recipient.slice(0, 8)} · 请核对原完成订阅`;
        const outcome = await deliverToChief(context, section.value.target, { id, agents: [recipient] }, line, serverId, signal);
        return outcome === 'target-in-loop' ? 'target-missing' : outcome;
      },
    });
    void loaded.then(records => {
      if (signal.aborted) return;
      for (const record of records) {
        if (Date.now() - record.lastAt <= WINDOW_MS) incidents.set(pairKey(...record.agents), record);
      }
    }).catch(failedRead);

    const save = async () => {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await atomicWrite(path, JSON.stringify({ incidents: [...incidents.values()] }));
      needsSave = false;
    };
    const queue = (read: () => Promise<void>) => {
      if (signal.aborted || failed) return;
      if (pending >= MAX_PENDING) {
        for (const key of series.keys()) clearSeries(key);
        return;
      }
      pending++;
      serial = serial.then(async () => {
        await loaded;
        if (!signal.aborted && !failed) await read();
      }).catch(failedRead).finally(() => { pending--; });
    };
    const clearSeries = (key: string) => {
      series.delete(key);
      watches.get(key)?.stop();
      watches.delete(key);
    };
    const clearAgent = (agentId: string, except?: string, closeIncident = true) => {
      for (const [key, rows] of series) {
        if (key !== except && rows.some(row => row.agentId === agentId || row.peerId === agentId)) clearSeries(key);
      }
      if (!closeIncident) return;
      for (const [key, record] of incidents) {
        if (key !== except && record.agents.includes(agentId)) {
          incidents.delete(key);
          needsSave = true;
        }
      }
    };
    const sweep = () => {
      const oldest = Date.now() - WINDOW_MS;
      for (const [key, rows] of series) if ((rows.at(-1)?.at ?? 0) < oldest) clearSeries(key);
      for (const [key, record] of incidents) {
        if (record.lastAt >= oldest) continue;
        incidents.delete(key);
        needsSave = true;
      }
    };
    context.alert(() => {
      const last = [...incidents.values()].sort((a, b) => b.lastAt - a.lastAt)[0];
      if (!last) return archived.alert();
      const withdrawal = last.withdrawal ? ` · ${WITHDRAWAL_STATUS[last.withdrawal]}` : '';
      return [`${alertLine(last)} · ${DELIVERY_STATUS[last.delivery]}${withdrawal}${incidents.size > 1 ? ` · 共 ${incidents.size} 起` : ''}`, archived.alert()].filter(Boolean).join(' · ');
    });

    const tryWithdraw = async (key: string, serverId: string) => {
      const incident = incidents.get(key);
      const watch = watches.get(key);
      const rows = series.get(key) ?? [];
      if (!incident || incident.withdrawal || !watch || !confirmed(rows) || !watch.confirms(rows)) return;
      const { client, paseo } = await context.services.daemon.ready();
      let ref;
      let id;
      try {
        const section = context.machine.section<EscalationSection>('escalation');
        const address = await lowerPriority(client, paseo, serverId, incident.agents, signal, section.ok ? section.value.target : undefined);
        if (!address || signal.aborted) return;
        const receiving = await client.fetchAgentTimeline(address.recipientId, { direction: 'tail', limit: 12, timeout: 2000 });
        if (!receiving.agent || receiving.agent.pendingPermissions?.length) return;
        if (receiving.agent.status === 'running') {
          const current = receiving.agent.activeTurn?.turnId;
          if (!current || receiving.gap || (receiving.hasOlder && receiving.entries[0]?.turnId === current)) return;
          const active = readSample(address.recipientId, serverId, current, receiving.entries);
          if (!active || active.peerId !== address.senderId) return;
        } else if (receiving.agent.status !== 'idle') return;
        ref = watch.ref(address.recipientId);
        id = withdrawalCandidate(await ref.list({ timeout: 2000 }), address, serverId, rows);
      } catch { return; }
      if (!id || signal.aborted) return;
      incident.withdrawal = 'started';
      await save();
      if (signal.aborted) return;
      try {
        const result = await ref.withdraw(id, { timeout: 3000 });
        incident.withdrawal = result.withdrawn ? 'withdrawn' : result.reason;
      } catch { incident.withdrawal = 'unknown'; }
      console.info(`[开发自动化] ${ID} ${incident.id} 撤回 ${incident.withdrawal}`);
      await save();
    };

    const remove = context.server.addHook('agent.turn.after', async ({ agent, turnId, outcome }) => {
      queue(async () => {
        if (turnId && seenTurns.get(agent.id) === turnId) return;
        if (turnId) {
          if (seenTurns.size >= 1024) seenTurns.clear();
          seenTurns.set(agent.id, turnId);
        }
        sweep();
        let sample: Sample | null = null;
        let serverId: string | undefined;
        let exactTurn = outcome.kind !== 'completed';
        let daemon;
        if (turnId) {
          try {
            daemon = await context.services.daemon.ready();
            if (signal.aborted) return;
            const info = daemon.client.getLastServerInfoMessage();
            serverId = info?.serverId;
            const legacy = !!serverId && !info?.features?.agentMessageQueue;
            if (outcome.kind === 'completed' || legacy) {
              const page = await daemon.client.fetchAgentTimeline(agent.id, { direction: 'tail', limit: 24, timeout: 3000 });
              if (outcome.kind === 'completed') {
                exactTurn = !page.gap && page.entries.some(row => row.turnId === turnId) &&
                  (!page.hasOlder || page.entries[0]?.turnId !== turnId);
                if (serverId && exactTurn) sample = readSample(agent.id, serverId, turnId, page.entries);
              }
              if (legacy && serverId && page.agent?.archivedAt) {
                // 状态文件故障由模块隔离处理，不能按“未发送”继续。
                await archived.observeTurn(agent.id, turnId, page.agent.archivedAt, page, serverId).catch(failedRead);
              }
            }
          } catch {
            // 连接、截断或轮次竞态分别由下一条完整记录重新建立证据。
          }
        }
        if (signal.aborted) return;
        const key = sample ? pairKey(sample.agentId, sample.peerId) : undefined;
        if (!key || !sample || !serverId) {
          clearAgent(agent.id, undefined, exactTurn);
          return;
        }
        clearAgent(agent.id, key);
        const previous = series.get(key) ?? [];
        const rows = appendSample(previous, sample);
        if (rows === previous) return;
        if (!rows.length) {
          clearSeries(key);
          return;
        }
        series.set(key, rows);
        if (daemon?.client.getLastServerInfoMessage()?.features?.agentMessageQueue && watches.size < 16 && !watches.has(key)) {
          const source = serverId;
          watches.set(key, watchPair(daemon.paseo, [sample.agentId, sample.peerId], source, () => {
            const incident = incidents.get(key);
            if (incident && !incident.withdrawal) queue(() => tryWithdraw(key, source));
          }));
        }
        const ongoing = incidents.get(key);
        if (ongoing) {
          ongoing.lastAt = Math.max(ongoing.lastAt, sample.at);
          needsSave = true;
          await tryWithdraw(key, serverId);
          return;
        }
        if (!confirmed(rows)) return;
        const incident: Incident = {
          id: randomUUID(), agents: [sample.agentId, sample.peerId],
          firstAt: rows[0]!.at, lastAt: sample.at, trips: rows.length / 2, delivery: 'started',
        };
        incidents.set(key, incident);
        // 先落意图，重启后接续观测，未知回执也不会触发第二次发送。
        await save();
        if (signal.aborted) return;
        await tryWithdraw(key, serverId);
        if (signal.aborted) return;
        incident.delivery = await deliver(context, incident, serverId, signal);
        console.info(`[开发自动化] ${ID} ${incident.agents.map(id => id.slice(0, 8)).join('/')} ${incident.trips} 轮，${incident.lastAt - incident.firstAt}ms，告警 ${incident.delivery}`);
        await save();
      });
    });
    const timer = setInterval(() => queue(() => measureTask('sweep-finish-loops', async () => {
      sweep();
      if (needsSave) await save();
    })), WINDOW_SWEEP_MS);
    timer.unref?.();
    return async () => {
      remove();
      clearInterval(timer);
      controller.abort();
      for (const watch of watches.values()) watch.stop();
      await serial;
      if (needsSave && !failed) await save();
    };
  },
};
