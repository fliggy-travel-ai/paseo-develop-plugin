import { measureTask } from '../../core/call-timing.ts';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { PluginServerContext } from '@getpaseo/plugin/server';
import { parseQuotaResetAt, QUOTA_LIMIT_TEXT } from '../../../shared/claude-accounts.ts';
import type { EscalationSnapshot } from '../../../shared/escalation.ts';
import type { Question } from '../../../shared/presence.ts';
import type { SharedDaemon } from '../../core/daemon.ts';
import { isMainSession, type RoleAgent, type RolesReader, type WorkspaceRoles, parseWorkspaceRoles } from '../../core/session-roles.ts';
import type { SettingsStore } from '../../core/settings-store.ts';
import { summarizeError } from '../../core/modules.ts';
import { Attempt } from '../../core/attempt.ts';
import { createAuditWriter } from '../../notify/audit.ts';
import type { NotifyConfig } from '../../notify/config.ts';
import { Engine, expireOutbox, quotaErrorKey, type Notice } from '../../notify/engine.ts';
import { duplicateWorkspaceIds, type AgentInfo, type WorkspaceInfo } from '../../notify/protocol.ts';
import { questionRequest } from '../../notify/routing.ts';
import { EscalationScheduleSchema, holdAsked } from '../../notify/schedule.ts';
import { loadState, saveState } from '../../notify/store.ts';
import { DEFAULT_LOCAL_CONFIRM_KEYWORDS } from '../../questions.ts';
import type { RuntimeSettings, EscalationSection } from './config.ts';
import { createSender } from './deliver.ts';
import { channelOpener, createAgentChannel, pickTarget } from './agent-channel.ts';
import { DeliveryHealth, deliveryFailureOf } from './delivery-health.ts';
import { prefilter } from './prefilter.ts';
import { QuotaAlerts, isQuotaError, postQuotaAlert, quotaWebhookConfigPath, quotaWebhookCredentials, quotaWebhookFileDir } from './quota.ts';
import { CLOSED_REASON_TEXT, EscalationRecords } from './records.ts';
import { EscalationReconciler, agentView } from './reconcile.ts';
import { buildAskedExtra, credentialFingerprint, postNotice, storeWebhookCredentials, webhookCredentials, type WebhookCredentials } from './webhook.ts';

export interface EscalationOptions {
  server: PluginServerContext;
  daemon: SharedDaemon;
  roles: RolesReader;
  /** 本模块的状态目录：`<状态目录>/escalation`。 */
  directory: string;
  machineName: string;
  section: EscalationSection;
  settings: SettingsStore<RuntimeSettings>;
  /** 旧插件仍启用时不能发送，否则同一事件会发两次。给出原因就不启动，面板显示原因。 */
  blocked?: string;
  /** 测试用：替换额度报警凭据的读取。 */
  quotaCredentials?: () => Promise<{ url: string; auth: string } | null>;
  log?: (line: string) => void;
  /** 测试用：替换凭据读取和投递。 */
  credentials?: () => Promise<WebhookCredentials>;
  /** 测试用：替换界面更换 webhook 时的 Keychain 写入。 */
  storeCredentials?: (credentials: WebhookCredentials) => Promise<void>;
  /** 本机确认关键词（来自 machine.json 的 ownerOnly.localKeywords）。 */
  localKeywords?: () => readonly string[];
  /** 在场状态快照读取，填入 asked 通知的 presence 字段。 */
  presence?: () => {
    mode: 'online' | 'offline' | 'unknown';
    source: 'bluetooth' | 'manual' | 'unavailable';
  } | null;
}

const WEBHOOK_CACHE_MS = 60_000;
/** 定时对账间隔：补上漏掉的钩子和订阅推送（重载、连接中断、跨重启的存量记录）。 */
const RECONCILE_MS = 60_000;

function quotaFailureKey(agentId: string, text: string | undefined, at: number): string | undefined {
  if (!text || !(QUOTA_LIMIT_TEXT.test(text) || isQuotaError(text))) return;
  const resetAt = parseQuotaResetAt(text, at);
  if (resetAt !== null) return quotaErrorKey(agentId, resetAt);
}

/**
 * 升级通知运行时。主会话（置顶工作区中的会话）的提问和错误按时段规则送到 Grok webhook；
 * 新建项目和工作区也通知；另有额度报警。与代答（answer.presence）互不依赖。
 * 子会话事件转发由 answer.quietChildren 负责，不在这里。
 */
export class EscalationRuntime {
  health: 'starting' | 'ready' | 'failed' = 'starting';
  error: string | null = null;
  readonly records: EscalationRecords;
  private readonly options: EscalationOptions;
  private readonly lifetime = new AbortController();
  private attempt: Attempt | null = null;
  private engine: Engine | null = null;
  private reconciler: EscalationReconciler | null = null;
  private readonly openExternal = new Map<string, Question>();
  private readonly statePath: string;
  private quotaAlerts: QuotaAlerts | null = null;
  private roles: WorkspaceRoles = parseWorkspaceRoles(null);
  private rolesError: string | null = null;
  private webhookCache: { at: number; value: EscalationSnapshot['webhook'] } | null = null;
  private stopped = false;
  private readonly inflight = new Set<Promise<unknown>>();
  /** 共享连接；幕僚长通道的目标解析和测试通知用。 */
  private handles: Pick<Awaited<ReturnType<SharedDaemon['ready']>>, 'paseo' | 'client'> | null = null;
  private targetCache: { at: number; value: NonNullable<EscalationSnapshot['target']> } | null = null;
  /** 同一 webhook 连续投递失败的计数，达到阈值时快照 error 告警。 */
  private readonly deliveryHealth: DeliveryHealth;

  constructor(options: EscalationOptions) {
    this.options = options;
    this.deliveryHealth = new DeliveryHealth(line => this.log(line));
    this.records = new EscalationRecords(join(options.directory, 'records.json'));
    // 影子模式已删除：只用 state.json；旧的 state-shadow.json 不读不写。
    this.statePath = join(options.directory, 'state.json');
  }

  private log(line: string) { (this.options.log ?? console.error)(`[开发自动化·升级通知] ${line}`); }
  private settings(): RuntimeSettings {
    return this.options.settings.read();
  }
  private credentials(): Promise<WebhookCredentials> {
    return this.options.credentials ? this.options.credentials() : webhookCredentials(this.options.section.webhook);
  }

  /** 连接守护进程并开始监听。失败时清掉已注册的钩子和订阅再抛错，调用方稍后重试。 */
  async start(): Promise<void> {
    this.attempt?.cancel();
    const attempt = new Attempt();
    this.attempt = attempt;
    if (this.stopped) attempt.cancel();
    if (this.options.blocked) { attempt.cancel(); return; }
    try { await this.begin(attempt); }
    catch (error) { attempt.cancel(); throw error; }
  }

  /** 每次 await 之后检查 attempt，停止或失败清理后不再注册任何东西；清理后才登记的清理函数立即执行。 */
  private async begin(attempt: Attempt): Promise<void> {
    const { paseo, client } = await this.options.daemon.ready();
    attempt.check();
    this.handles = { paseo, client };
    const { directory, machineName, section, server } = this.options;
    const state = await loadState(this.statePath);
    attempt.check();
    const auditPath = join(directory, 'events.jsonl');
    const write = createAuditWriter(auditPath);
    const audit = (entry: Record<string, unknown>) => this.track(write(entry));
    const reconciler = new EscalationReconciler({
      records: this.records,
      audit,
      lookup: async id => {
        const ref = paseo.agents.ref(id);
        if (!(await ref.refresh())) return null;
        const current = ref.current();
        return current ? agentView(current) : null;
      },
      log: line => this.log(line),
    });
    this.reconciler = reconciler;
    const config: NotifyConfig = {
      hostId: machineName, machine: machineName, delivery: 'live', mains: [''], children: {}, coalesceWindowSeconds: 60,
      hold: (first, now) => holdAsked(EscalationScheduleSchema.parse(this.schedule()))(first, now),
    };
    // 重载不补发旧事件：清掉早于本次启动的积压；仍待答的问题由 pending 重建后正常投递。
    const bootDrops = expireOutbox(state, Date.now(), Date.now());
    for (const drop of bootDrops) await audit({ phase: 'outbox-expired', mode: config.delivery, ...drop });
    if (bootDrops.length) await saveState(this.statePath, state);
    attempt.check();

    const workspaces = new Map<string, WorkspaceInfo>();
    const enrichNotice = (notice: Notice) => {
      if (notice.events?.length) {
        for (const member of notice.events) enrichNotice(member);
      }
      if (notice.event !== 'asked') return;
      const d = notice.data as { source?: string; title?: string; id?: string } | null;
      if (!notice.agentId && d?.source === 'browser') {
        if (typeof d.title === 'string' && d.title) notice.title = d.title;
        else if (!notice.title) notice.title = '网页会话提问';
        if (typeof d.id === 'string' && d.id) {
          notice.requestId ??= d.id;
          notice.permissionId ??= d.id;
        }
      }
      const agent = notice.agentId ? engine.state.agents?.[notice.agentId] : undefined;
      const parent = agent?.parentAgentId ? engine.state.agents?.[agent.parentAgentId] : undefined;
      const serverId = (client as { getLastServerInfoMessage?: () => { serverId?: string } | null }).getLastServerInfoMessage?.()?.serverId ?? null;
      const workspaceTitle = notice.workspaceId ? (workspaces.get(notice.workspaceId)?.name ?? null) : null;
      const localKeywords = this.options.localKeywords?.() ?? section.ownerOnly?.localKeywords ?? DEFAULT_LOCAL_CONFIRM_KEYWORDS;
      const presence = this.options.presence?.() ?? null;
      notice.extra = {
        ...(notice.extra ?? {}),
        ...buildAskedExtra(notice, {
          serverId,
          workspaceTitle,
          agentLabels: agent?.labels ?? null,
          parentLabels: parent?.labels ?? null,
          localKeywords,
          presence,
        }),
      };
    };

    const rawSend = createSender({
      audit,
      isMain: id => config.mains.includes(id),
      prefilter: payload => prefilter(section.prefilter, payload),
      credentials: () => this.credentials(),
      post: (notice, credentials) => postNotice(notice, credentials, this.lifetime.signal),
      records: this.records,
      ...(section.channel === 'paseo-agent' ? {
        agentChannel: createAgentChannel({
          target: section.target,
          sourceServerId: client.getLastServerInfoMessage()?.serverId ?? null,
          open: channelOpener(async () => ({ paseo, client }), this.lifetime.signal),
          needOf: id => { const labels = engine.state.agents?.[id]?.labels; return labels?.need || labels?.issue || null; },
        }),
      } : {}),
      onDelivered: () => this.deliveryHealth.clear(),
      // 插件停止打断的请求不算投递失败。
      onFailed: (fingerprint, error) => { if (!this.lifetime.signal.aborted) this.deliveryHealth.failed(fingerprint, deliveryFailureOf(error)); },
      log: line => console.log(line),
    });
    const send = async (notice: Notice) => {
      enrichNotice(notice);
      await rawSend(notice);
      const d = notice.data as { source?: string; id?: string; fingerprint?: string } | null;
      if (notice.event === 'asked' && !notice.agentId && d?.source === 'browser' && d.id && d.fingerprint) {
        engine.state.seen[`browser:${d.id}:${d.fingerprint}`] = Date.now();
      }
    };
    const engine = new Engine(config, state, next => saveState(this.statePath, next), send, async (id, request) => {
      if (!id) return this.openExternal.has(request);
      const ref = paseo.agents.ref(id);
      const snapshot = await ref.refresh();
      if (!snapshot) return false;
      return ref.pendingPermissions?.some(p => p.id === request) ?? false;
    }, audit);
    engine.onResolved = (agentId, requestId) => reconciler.closeRequest(agentId, requestId).then(() => {});
    this.engine = engine;
    const refreshRoles = async () => {
      try { this.roles = await this.options.roles.read(); this.rolesError = null; }
      catch (error) {
        const message = summarizeError(error);
        // 读不到置顶状态时保留上次结果，不把所有会话当作没有主会话。
        if (this.rolesError !== message) this.log(`读取置顶工作区失败：${message}`);
        this.rolesError = message;
      }
    };
    // 订阅列表中还在的会话（订阅不含已归档会话）。查父会话只认列表里的，归档的前任不算父会话。
    const listed = new Set<string>();
    const lookup = (id: string) => listed.has(id) ? engine.state.agents![id] as RoleAgent | undefined : undefined;
    const updateAgent = (agent: AgentInfo & { status?: string }) => {
      const previous = engine.state.agents![agent.id];
      const labels = agent.labels || previous?.labels;
      const parentAgentId = agent.parentAgentId === undefined ? labels?.['paseo.parent-agent-id'] || previous?.parentAgentId : agent.parentAgentId;
      const info: AgentInfo = { id: agent.id, workspaceId: agent.workspaceId ?? previous?.workspaceId, title: agent.title ?? previous?.title, provider: agent.provider ?? previous?.provider, labels, parentAgentId };
      engine.metadata(info);
      const at = config.mains.indexOf(agent.id);
      const main = isMainSession(info, this.roles, lookup);
      if (main && at < 0) config.mains.push(agent.id);
      else if (!main && at >= 0) config.mains.splice(at, 1);
    };
    const refreshClassification = () => { for (const agent of Object.values(engine.state.agents!)) updateAgent(agent); };
    const tick = async () => { if (this.settings().enabled) await engine.tick(); };
    const run = (fn: () => Promise<unknown>) => {
      void this.track(engine.serial(async () => { await refreshRoles(); refreshClassification(); return fn(); })).catch(error => this.log(`通知处理失败，保留待处理状态：${summarizeError(error)}`));
    };
    const asked = async (agent: { id: string }, request: { id: string; kind?: string; name?: string }) => {
      if (config.mains.includes(agent.id) && questionRequest(request)) await engine.asked(agent.id, request.id, request);
    };

    await this.watchWorkspaces(attempt, paseo, engine, workspaces, run, refreshRoles);
    attempt.check();

    attempt.add(server.addHook('agent.permission.before', async e => {
      if (attempt.cancelled) return;
      await engine.serial(async () => { await refreshRoles(); updateAgent(e.agent as never); await asked(e.agent, e.request as never); await tick(); });
    }));
    attempt.add(server.addHook('agent.permission.after', async e => {
      if (attempt.cancelled) return;
      await engine.serial(async () => {
        await refreshRoles(); updateAgent(e.agent as never);
        if (config.mains.includes(e.agent.id)) await engine.resolved(e.agent.id, e.requestId, e.resolution, true);
        // 已不再是主会话（置顶取消）的旧升级事件同样结束。
        else await reconciler.closeRequest(e.agent.id, e.requestId);
        await tick();
      });
    }));
    attempt.add(server.addHook('agent.turn.after', async e => {
      if (attempt.cancelled) return;
      const at = Date.now();
      await engine.serial(async () => {
        await refreshRoles(); updateAgent(e.agent as never);
        if (config.mains.includes(e.agent.id) && e.outcome.kind === 'failed') {
          const key = quotaFailureKey(e.agent.id, e.outcome.error.message, at);
          await engine.turnEnded(e.agent.id, e.turnId, e.outcome, undefined, at, key);
        }
        await tick();
      });
      // 主会话因限额失败的轮次立即触发额度报警，其余交给周期巡检。
      if (e.outcome.kind === 'failed' && isQuotaError(e.outcome.error?.message) && config.mains.includes(e.agent.id))
        void this.quotaAlerts?.onSessionQuotaError(e.agent.id, e.outcome.error.message).catch(() => this.log('额度报警检查失败'));
    }));

    const { subscription } = await paseo.agents.list({ subscribe: {}, signal: this.lifetime.signal });
    attempt.add(() => { void subscription.release().catch(() => {}); });
    attempt.check();
    const statuses = new Map<string, { status: string; turnId?: string }>();
    const settle = async (agent: Parameters<typeof agentView>[0] & { id: string }) => {
      if (this.records.agentsWithOpen().includes(agent.id)) await reconciler.settle(agent.id, agentView(agent));
    };
    attempt.add(subscription.subscribe({
      snapshot: ({ entries }) => {
        run(async () => {
          // 先登记全部会话，再逐个判定：子会话排在父会话前面时也能查到父会话。
          listed.clear();
          for (const { agent } of entries) listed.add(agent.id);
          for (const { agent } of entries) updateAgent(agent as never);
          for (const { agent } of entries) {
            updateAgent(agent as never);
            statuses.set(agent.id, { status: agent.status, turnId: agent.activeTurn?.turnId });
            await settle(agent);
            if (config.mains.includes(agent.id)) for (const request of agent.pendingPermissions ?? []) await asked(agent, request as never);
          }
          await tick();
        });
      },
      update: message => {
        if (message.type !== 'agent_update') return;
        // 移出列表（例如归档）时逐个查询现状，不凭移出本身结束。
        if (message.payload.kind !== 'upsert') { const { agentId } = message.payload; run(async () => { listed.delete(agentId); refreshClassification(); await reconciler.sweep(); }); return; }
        const agent = message.payload.agent;
        const receivedAt = Date.now();
        run(async () => {
          listed.add(agent.id);
          updateAgent(agent as never);
          await settle(agent);
          const previous = statuses.get(agent.id);
          statuses.set(agent.id, { status: agent.status, turnId: agent.activeTurn?.turnId });
          if (previous && previous.status !== agent.status && agent.status === 'error' && config.mains.includes(agent.id)) {
            const updatedAt = Date.parse(agent.updatedAt);
            const at = Number.isFinite(updatedAt) ? updatedAt : receivedAt;
            let key = quotaFailureKey(agent.id, agent.lastError, at);
            if (!key && previous.turnId) {
              // 状态快照可能没有错误原文。只取刚结束的同一轮，以免把上一轮的额度错误用到本轮。
              try {
                const page = await paseo.agents.ref(agent.id).timeline.refetch({ direction: 'tail', limit: 1, wholeTurns: true });
                for (const { turnId, item, timestamp } of [...page.entries].reverse()) {
                  if (turnId !== previous.turnId) continue;
                  const text = item.type === 'error' || item.type === 'notification' ? item.message
                    : item.type === 'assistant_message' ? item.text : undefined;
                  const itemAt = Date.parse(timestamp);
                  key = quotaFailureKey(agent.id, text, Number.isFinite(itemAt) ? itemAt : at);
                  if (key) break;
                }
              } catch {
                this.log('无法读取出错轮次的时间线，使用会话状态记录升级事件');
              }
            }
            await engine.enqueue('error', agent.id, { previous: previous.status, status: agent.status }, key ?? `state:${randomUUID()}`);
          }
          for (const request of agent.pendingPermissions ?? []) await asked(agent, request as never);
          await tick();
        });
      },
    }));

    for (const question of this.openExternal.values()) {
      run(async () => {
        await this.enqueueExternalInEngine(question);
        await tick();
      });
    }
    const timer = setInterval(() => run(() => measureTask('deliver-escalations', tick)), 1000);
    attempt.add(() => clearInterval(timer));
    // 存量记录：回填请求编号后立即对账一次（只结束已归档或不存在的），之后定时对账。
    // 引擎对账同样按等待列表判断，启动宽限期内不做。
    const reconcile = async () => { await reconciler.sweep(); if (reconciler.trusted()) await engine.reconcilePending(); };
    run(async () => { await reconciler.backfill(auditPath); await reconcile(); });
    const reconcileTimer = setInterval(() => run(() => measureTask('reconcile-escalations', reconcile)), RECONCILE_MS);
    attempt.add(() => clearInterval(reconcileTimer));
    if (section.quotaAlerts.enabled) {
      this.quotaAlerts = new QuotaAlerts({
        listReports: () => client.listUsageReports(),
        listAgentReports: agentId => client.listUsageReports({ agentId }),
        credentials: () => this.quotaCredentials(),
        post: (payload, credentials) => postQuotaAlert(payload, credentials, this.lifetime.signal),
        audit,
        mains: () => config.mains.map(id => engine.state.agents![id]).filter(Boolean).map(a => ({ agentId: a!.id, workspaceId: a!.workspaceId || null, title: a!.title || null, provider: a!.provider || null })),
        machine: machineName,
        hostId: machineName,
        statePath: join(directory, 'quota-alerts.json'),
        enabled: () => this.settings().enabled,
      });
      const alerts = this.quotaAlerts;
      attempt.add(() => { void this.track(alerts.stop()); if (this.quotaAlerts === alerts) this.quotaAlerts = null; });
      await alerts.start();
      attempt.check();
    }
    this.health = 'ready';
    this.error = null;
    this.log('已启动');
  }

  private async watchWorkspaces(attempt: Attempt, paseo: Awaited<ReturnType<SharedDaemon['ready']>>['paseo'], engine: Engine, workspaces: Map<string, WorkspaceInfo>, run: (fn: () => Promise<unknown>) => void, refreshRoles: () => Promise<void>) {
    const { newObjects, newProjects, newWorkspaces } = this.options.section;
    const pathOf = async (path: string) => { try { return await realpath(path); } catch { return path.replace(/\/$/, ''); } };
    const announce = async (workspace: { id: string; name: string | null }, path: string, duplicates: string[]) => {
      await engine.enqueue('new_workspace', '', { workspaceId: workspace.id, title: workspace.name ?? '', path, duplicateWorkspaceIds: duplicates }, `workspace:${workspace.id}`);
      const job = engine.state.outbox.find(item => item.notice.key === `workspace:${workspace.id}`);
      if (job) { job.notice.workspaceId = workspace.id; job.notice.title = workspace.name ?? null; }
      if (this.settings().enabled) await engine.tick();
    };
    if (paseo.workspaces?.list) {
      const baseline = await paseo.workspaces.list({ subscribe: {} });
      if (baseline.subscription) { const owned = baseline.subscription; attempt.add(() => { void owned.release().catch(() => {}); }); }
      attempt.check();
      for (const w of baseline.entries) workspaces.set(w.id, { id: w.id, name: w.name, labels: w.labels, path: await pathOf(w.workspaceDirectory || w.projectRootPath) });
      const stopWorkspaces = baseline.subscription?.subscribe({
        snapshot: ({ entries }) => {
          void (async () => {
            workspaces.clear();
            for (const w of entries) workspaces.set(w.id, { id: w.id, name: w.name, labels: w.labels, path: await pathOf(w.workspaceDirectory || w.projectRootPath) });
          })().catch(() => this.log('工作区快照处理失败'));
        },
        update: message => {
          if (message.type !== 'workspace_update') return;
          const update = message.payload;
          if (update.kind === 'remove') { workspaces.delete(update.id); return; }
          run(async () => {
            const w = update.workspace;
            const known = workspaces.has(w.id);
            const path = await pathOf(w.workspaceDirectory || w.projectRootPath);
            const duplicates = duplicateWorkspaceIds(workspaces, w.id, path);
            workspaces.set(w.id, { id: w.id, name: w.name, labels: w.labels, path });
            if (!known && newWorkspaces) await announce(w, path, duplicates);
          });
        },
      });
      if (stopWorkspaces) attempt.add(stopWorkspaces);
    }
    if (newWorkspaces) {
      // 创建钩子覆盖创建瞬间，订阅用于补漏。相同工作区共用去重键。
      attempt.add(this.options.server.addHook('workspace.create.after', async e => {
        if (attempt.cancelled) return;
        await engine.serial(async () => {
          await refreshRoles();
          const w = e.workspace;
          const path = await pathOf(w.cwd);
          await announce(w, path, duplicateWorkspaceIds(workspaces, w.id, path));
        });
      }));
    }
    if (!(newProjects ?? newObjects) || !paseo.projects?.list) return;
    const projects = await paseo.projects.list();
    attempt.check();
    const known = new Set(projects.projects.map(p => p.projectId));
    attempt.add(paseo.projects.subscribe(update => {
      if (update.kind !== 'upsert' || known.has(update.project.projectId)) return;
      known.add(update.project.projectId);
      run(async () => {
        await engine.enqueue('new_project', '', update.project, `project:${update.project.projectId}`);
        const job = engine.state.outbox.find(item => item.notice.key === `project:${update.project.projectId}`);
        if (job) job.notice.title = update.project.projectDisplayName;
        if (this.settings().enabled) await engine.tick();
      });
    }));
  }

  private async enqueueExternalInEngine(question: Question) {
    const engine = this.engine;
    if (!engine || question.source !== 'browser' || question.delegatedTo) return;
    const browserKey = `browser:${question.id}:${question.fingerprint}`;
    const pendingKey = JSON.stringify(['', question.id]);
    const askedKey = `asked:${pendingKey}`;
    if (
      engine.state.seen[browserKey] !== undefined ||
      engine.state.outbox.some(item => item.notice.key === askedKey && (item.notice.data as { fingerprint?: string } | null)?.fingerprint === question.fingerprint)
    ) {
      return;
    }
    const existingPending = engine.state.pending[pendingKey];
    if (existingPending && (existingPending.data as { fingerprint?: string } | null)?.fingerprint === question.fingerprint) {
      return;
    }
    delete engine.state.seen[askedKey];
    delete engine.state.seen[`permission:${question.id}`];
    delete engine.state.pending[pendingKey];
    const data = {
      kind: 'question',
      name: 'AskUserQuestion',
      source: 'browser',
      id: question.id,
      fingerprint: question.fingerprint,
      instanceId: question.instanceId ?? null,
      sessionId: question.sessionId,
      url: question.url ?? null,
      title: question.title,
      input: { questions: question.prompts },
    };
    const firstSeen = Date.parse(question.at) || Date.now();
    await engine.asked('', question.id, data, firstSeen);
  }

  /** 将非委托的网页提问（source === 'browser' 且无 delegatedTo）送入升级通道，按与原生提问相同的待答与时段规则处理。 */
  enqueueExternal(question: Question): void {
    if (this.stopped || question.source !== 'browser' || question.delegatedTo) return;
    const existing = this.openExternal.get(question.id);
    const snapshot = structuredClone(question);
    this.openExternal.set(snapshot.id, snapshot);
    if (existing && existing.fingerprint === snapshot.fingerprint) return;
    const engine = this.engine;
    if (!engine) return;
    void this.track(engine.serial(async () => {
      await this.enqueueExternalInEngine(snapshot);
      if (this.settings().enabled) await engine.tick();
    })).catch(error => this.log(`网页提问升级入队失败：${summarizeError(error)}`));
  }

  /** 网页提问结束或被关联到云端原生提问时，结束对应的升级记录（仅在未结束状态转为结束时落盘）。 */
  closeExternal(questionId: string): void {
    const hadOpen = this.openExternal.delete(questionId);
    const hasRecordOpen = this.records.pending().some(r => r.agentId === '' && r.requests?.some(req => req.requestId === questionId && !req.done));
    if (hasRecordOpen) {
      if (this.reconciler) {
        void this.track(this.reconciler.closeRequest('', questionId)).catch(() => {});
      } else {
        this.records.closeRequest('', questionId, 'resolved');
      }
    }
    const engine = this.engine;
    if (!engine) return;
    const pendingKey = JSON.stringify(['', questionId]);
    const hasEngineState = Boolean(
      engine.state.pending[pendingKey] ||
      engine.state.outbox.some(x => x.notice.agentId === '' && x.notice.requestId === questionId && x.notice.event === 'asked'),
    );
    if (!hadOpen && !hasEngineState) return;
    void this.track(engine.serial(async () => {
      if (
        !engine.state.pending[pendingKey] &&
        !engine.state.outbox.some(x => x.notice.agentId === '' && x.notice.requestId === questionId && x.notice.event === 'asked')
      ) {
        return;
      }
      await engine.resolved('', questionId, undefined, false);
    })).catch(() => {});
  }

  private quotaCredentials() {
    return this.options.quotaCredentials ? this.options.quotaCredentials() : quotaWebhookCredentials(process.env, quotaWebhookConfigPath(), quotaWebhookFileDir(process.env, this.options.section.quotaAlerts.fileDirectory));
  }

  /** 额度报警开了但没有凭据时的警告，页面显示；60 秒内只查一次。 */
  private quotaWarning: { at: number; value: string | null } | null = null;
  private async quotaCredentialWarning(): Promise<string | null> {
    if (!this.options.section.quotaAlerts.enabled) return null;
    if (this.quotaWarning && Date.now() - this.quotaWarning.at < WEBHOOK_CACHE_MS) return this.quotaWarning.value;
    let value: string | null = null;
    try {
      if (!(await this.quotaCredentials())) value = '额度报警已开启，但没有找到凭据：报警只记录、不会发送。在 machine.json 的 escalation.quotaAlerts.fileDirectory 写凭据目录，或设置 QUOTA_WEBHOOK_URL 和 QUOTA_WEBHOOK_KEY。';
    } catch (error) { value = `额度报警凭据无法读取：${summarizeError(error)}`; }
    if (value && this.quotaWarning?.value !== value) this.log(value);
    this.quotaWarning = { at: Date.now(), value };
    return value;
  }

  private schedule() {
    const { timezone, immediate, delayMinutes } = this.settings();
    return { timezone, immediate, delayMinutes };
  }

  /** 停止后不再改动状态目录：等已开始的通知处理、写盘和额度扫描结束才返回。 */
  async stop() {
    this.stopped = true;
    this.lifetime.abort();
    this.attempt?.cancel();
    while (this.inflight.size) await Promise.allSettled([...this.inflight]);
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.inflight.add(work);
    work.then(() => this.inflight.delete(work), () => this.inflight.delete(work));
    return work;
  }

  markFailed(error: unknown) {
    this.health = 'failed';
    this.error = summarizeError(error);
  }

  async configure(patch: { enabled?: boolean; timezone?: string; immediate?: RuntimeSettings['immediate']; delayMinutes?: number }) {
    const before = this.settings();
    // 时段规则合并后整体校验，不合法就整个拒绝。
    EscalationScheduleSchema.parse({ timezone: patch.timezone ?? before.timezone, immediate: patch.immediate ?? before.immediate, delayMinutes: patch.delayMinutes ?? before.delayMinutes });
    const wasEnabled = before.enabled;
    this.options.settings.update(patch);
    // 关闭升级通知时清除投递告警；重新打开后从 0 开始计数。
    if (wasEnabled && patch.enabled === false) this.deliveryHealth.clear();
    return this.snapshot();
  }

  private async webhookStatus(force = false): Promise<EscalationSnapshot['webhook']> {
    if (!force && this.webhookCache && Date.now() - this.webhookCache.at < WEBHOOK_CACHE_MS) return this.webhookCache.value;
    let value: EscalationSnapshot['webhook'];
    try {
      const { hostname, fingerprint } = credentialFingerprint(await this.credentials());
      value = { configured: true, hostname, fingerprint };
    } catch { value = { configured: false, hostname: null, fingerprint: null }; }
    this.webhookCache = { at: Date.now(), value };
    return value;
  }

  async configureWebhook(input: { url: string; auth?: string }) {
    const { section } = this.options;
    const auth = input.auth ?? (await webhookCredentials(section.webhook).then(item => item.auth, () => { throw new Error('没有已保存的鉴权头，请同时填写鉴权头'); }));
    const credentials = { url: input.url, auth };
    await (this.options.storeCredentials ? this.options.storeCredentials(credentials) : storeWebhookCredentials(section.webhook, credentials));
    this.webhookCache = null;
    this.deliveryHealth.clear();
    return this.webhookStatus(true);
  }

  async testWebhook(): Promise<{ sent: boolean; message: string }> {
    if (this.options.blocked) return { sent: false, message: this.options.blocked };
    const notice = {
      id: randomUUID(), key: `test:${randomUUID()}`, event: 'test', agentId: '', hostId: this.options.machineName, machine: this.options.machineName,
      workspaceId: null, title: '测试通知', provider: null, permissionId: null, firstSeenAt: new Date().toISOString(), answeredBy: null,
      provenance: 'not_applicable', questionSummary: { text: '', questions: [], options: [], recommended: [] }, needsUser: false, wake: 'none',
      coalesceWindowSeconds: 60, at: Date.now(), data: { test: true },
    } as Notice;
    if (this.options.section.channel === 'paseo-agent') {
      const handles = this.handles;
      if (!handles) return { sent: false, message: '测试通知发送失败：还没有连上守护进程' };
      try {
        const delivered = await createAgentChannel({ target: this.options.section.target, open: channelOpener(async () => handles, this.lifetime.signal) })(notice);
        this.deliveryHealth.clear();
        this.targetCache = null;
        return { sent: true, message: `测试通知已排队发给幕僚长会话（${delivered.title || delivered.agentId}）` };
      } catch (error) { return { sent: false, message: `测试通知发送失败：${summarizeError(error)}` }; }
    }
    try {
      await postNotice(notice, await this.credentials(), this.lifetime.signal);
      // webhook 已接受请求：连续失败的告警不再成立。
      this.deliveryHealth.clear();
      return { sent: true, message: '测试通知已发送，结果未确认' };
    } catch (error) { return { sent: false, message: `测试通知发送失败：${summarizeError(error)}` }; }
  }

  acknowledge(id: string) { return this.records.acknowledge(id); }

  /** 幕僚长通道当前解析到的目标会话，60 秒内只查一次；webhook 通道返回 null。 */
  private async targetStatus(): Promise<EscalationSnapshot['target']> {
    const { channel, target } = this.options.section;
    if (channel !== 'paseo-agent') return null;
    if (this.targetCache && Date.now() - this.targetCache.at < WEBHOOK_CACHE_MS) return this.targetCache.value;
    const base = { workspaceLabel: target.workspaceLabel, agentLabels: target.agentLabels };
    const handles = this.handles;
    let value: NonNullable<EscalationSnapshot['target']>;
    if (!handles) value = { found: false, agentId: null, title: null, host: null, ...base, error: '还没有连上守护进程' };
    else {
      try {
        const host = await channelOpener(async () => handles, this.lifetime.signal)(target.serverId);
        let chief;
        try { chief = pickTarget(target, await host.workspaces(), await host.agents(target.agentLabels)); }
        finally { await host.close?.().catch(() => {}); }
        value = { found: Boolean(chief), agentId: chief?.id ?? null, title: chief?.title ?? null, host: await this.hostName(handles.client, target.serverId), ...base, error: null };
      } catch { value = { found: false, agentId: null, title: null, host: null, ...base, error: '连不上目标主机或读不到会话列表' }; }
    }
    this.targetCache = { at: Date.now(), value };
    return value;
  }

  /** 已登记主机的标签；读不到时本机用机器名，另一台主机用 serverId。 */
  private async hostName(client: Pick<Awaited<ReturnType<SharedDaemon['ready']>>, 'client'>['client'], serverId: string | undefined): Promise<string> {
    try {
      const directory = await client.listHosts();
      if (!serverId || serverId === directory.self.serverId) return directory.self.label || this.options.machineName;
      return directory.hosts.find(host => host.serverId === serverId)?.label || serverId;
    } catch { return serverId ?? this.options.machineName; }
  }

  async snapshot(): Promise<EscalationSnapshot> {
    const settings = this.settings();
    const blocked = this.options.blocked ?? null;
    const failed = this.health === 'failed' || blocked !== null;
    return {
      enabled: settings.enabled,
      status: failed ? 'error' : settings.enabled ? 'running' : 'stopped',
      error: this.error ?? blocked ?? this.options.settings.error() ?? this.rolesError ?? (settings.enabled ? this.deliveryHealth.alert() ?? await this.quotaCredentialWarning() : null),
      blockedReason: blocked,
      timezone: settings.timezone,
      immediate: settings.immediate,
      delayMinutes: settings.delayMinutes,
      webhook: await this.webhookStatus(),
      channel: this.options.section.channel ?? 'webhook',
      target: await this.targetStatus(),
      pendingEvents: this.records.pending().map(item => ({ id: item.id, agentId: item.agentId, sessionTitle: item.sessionTitle, workspaceId: item.workspaceId, questionText: item.questionText, notifiedAt: item.at, delivery: item.delivery })),
      recentDeliveries: this.records.recent().map(item => ({ id: item.id, agentId: item.agentId, sessionTitle: item.sessionTitle, summary: item.summary, at: item.at, delivery: item.delivery, status: item.status })),
      recentClosures: this.records.closures().map(item => ({ id: item.id, agentId: item.agentId, sessionTitle: item.sessionTitle, summary: item.summary, at: item.closedAt!, reason: CLOSED_REASON_TEXT[item.closedReason!] ?? '来源已不再等待' })),
    };
  }
}

