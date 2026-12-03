import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { atomicWrite } from '../../storage.ts';
import { channelOpener, pickTarget } from '../answer-escalation/agent-channel.ts';
import type { EscalationSection } from '../answer-escalation/config.ts';
import { isMainInstance, type Context, type Module } from '../types.ts';
import { appendSample, confirmed, pairKey, readSample, WINDOW_MS, type Sample } from './detect.ts';

const ID = 'ops.finishLoop';
const MAX_PENDING = 64;
const WINDOW_SWEEP_MS = 30_000;
const IncidentSchema = z.object({
  id: z.uuid(),
  agents: z.tuple([z.string().min(1), z.string().min(1)]),
  firstAt: z.number().finite(),
  lastAt: z.number().finite(),
  trips: z.number().int().positive(),
  delivery: z.enum(['started', 'queued', 'target-missing', 'target-in-loop', 'unknown', 'unavailable']),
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

async function deliver(context: Context, incident: Incident, localServerId: string, signal: AbortSignal): Promise<Incident['delivery']> {
  const section = context.machine.section<EscalationSection>('escalation');
  if (!section.ok) return 'unavailable';
  const target = section.value.target;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  const open = channelOpener(() => context.services.daemon.ready(), deadline);
  let host;
  try { host = await open(target.serverId); }
  catch { return 'unavailable'; }
  try {
    const chief = pickTarget(target, await host.workspaces(), await host.agents(target.agentLabels));
    if (!chief) return 'target-missing';
    if ((!target.serverId || target.serverId === localServerId) && incident.agents.includes(chief.id)) return 'target-in-loop';
    if (deadline.aborted) return 'unavailable';
    try { await host.send(chief.id, alertLine(incident), incident.id); }
    catch { return 'unknown'; }
    return 'queued';
  } catch {
    return 'unavailable';
  } finally {
    await host.close?.().catch(() => {});
  }
}

const DELIVERY_STATUS: Record<Incident['delivery'], string> = {
  started: '发送结果待确认',
  queued: '已提交幕僚长队列',
  'target-missing': '找不到幕僚长会话',
  'target-in-loop': '幕僚长会话在空转中，已保留控制台告警',
  unknown: '幕僚长通知结果未知',
  unavailable: '幕僚长通道不可用',
};

export const finishLoopModule: Module = {
  id: ID,
  label: '完成通知空转',
  defaultEnabled: true,
  appliesTo: isMainInstance,
  register(context) {
    const directory = join(context.stateDirectory, 'finish-loop');
    const path = join(directory, 'incidents.json');
    const controller = new AbortController();
    const { signal } = controller;
    const series = new Map<string, readonly Sample[]>();
    const incidents = new Map<string, Incident>();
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
        series.clear();
        return;
      }
      pending++;
      serial = serial.then(async () => {
        await loaded;
        if (!signal.aborted && !failed) await read();
      }).catch(failedRead).finally(() => { pending--; });
    };
    const clearAgent = (agentId: string, except?: string) => {
      for (const [key, rows] of series) {
        if (key !== except && rows.some(row => row.agentId === agentId || row.peerId === agentId)) series.delete(key);
      }
      for (const [key, record] of incidents) {
        if (key !== except && record.agents.includes(agentId)) {
          incidents.delete(key);
          needsSave = true;
        }
      }
    };
    const sweep = () => {
      const oldest = Date.now() - WINDOW_MS;
      for (const [key, rows] of series) if ((rows.at(-1)?.at ?? 0) < oldest) series.delete(key);
      for (const [key, record] of incidents) {
        if (record.lastAt >= oldest) continue;
        incidents.delete(key);
        needsSave = true;
      }
    };
    context.alert(() => {
      const last = [...incidents.values()].sort((a, b) => b.lastAt - a.lastAt)[0];
      return last ? `${alertLine(last)} · ${DELIVERY_STATUS[last.delivery]}${incidents.size > 1 ? ` · 共 ${incidents.size} 起` : ''}` : null;
    });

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
        if (turnId && outcome.kind === 'completed') {
          try {
            const { client } = await context.services.daemon.ready();
            if (signal.aborted) return;
            serverId = client.getLastServerInfoMessage()?.serverId;
            const page = await client.fetchAgentTimeline(agent.id, { direction: 'tail', limit: 1, wholeTurns: true, timeout: 3000 });
            if (serverId) sample = readSample(agent.id, serverId, turnId, page.entries);
          } catch {
            // 连接、截断或轮次竞态分别由下一条完整记录重新建立证据。
          }
        }
        if (signal.aborted) return;
        const key = sample ? pairKey(sample.agentId, sample.peerId) : undefined;
        if (!key || !sample || !serverId) {
          clearAgent(agent.id);
          return;
        }
        clearAgent(agent.id, key);
        const previous = series.get(key) ?? [];
        const rows = appendSample(previous, sample);
        if (rows === previous) return;
        series.set(key, rows);
        const ongoing = incidents.get(key);
        if (ongoing) {
          ongoing.lastAt = Math.max(ongoing.lastAt, sample.at);
          needsSave = true;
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
        incident.delivery = await deliver(context, incident, serverId, signal);
        console.info(`[开发自动化] ${ID} ${incident.agents.map(id => id.slice(0, 8)).join('/')} ${incident.trips} 轮，${incident.lastAt - incident.firstAt}ms，告警 ${incident.delivery}`);
        await save();
      });
    });
    const timer = setInterval(() => queue(async () => {
      sweep();
      if (needsSave) await save();
    }), WINDOW_SWEEP_MS);
    timer.unref?.();
    return async () => {
      remove();
      clearInterval(timer);
      controller.abort();
      await serial;
      if (needsSave && !failed) await save();
    };
  },
};
