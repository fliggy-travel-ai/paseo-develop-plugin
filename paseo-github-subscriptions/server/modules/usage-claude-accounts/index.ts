import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { PaseoAgentTimelineHandle, PaseoAgentTimelineRefetchOptions } from '@getpaseo/client';
import * as rpc from '../../../shared/claude-accounts.ts';
import { claudeMembershipList, claudeMembershipSet, MembershipEmailSchema, type MembershipAccount } from '../../../shared/claude-membership.ts';
import { continuityInput } from '../../../shared/continuity-input.ts';
import { legacyPluginStatus } from '../../core/legacy-plugins.ts';
import { createSettingsStore } from '../../core/settings-store.ts';
import { isMainInstance, type Module } from '../types.ts';
import { APPLE_SUFFIX, isAppleRelay, listAccounts } from './accounts.ts';
import { CLAUDE_ACCOUNTS_FALLBACK, ClaudeAccountsSectionSchema, QuotaSettingsSchema, quotaDefaults, type ClaudeAccountsSection } from './config.ts';
import { ContinuousUsage } from './continuous-usage.ts';
import { backupConfigFile, verifyProviderEntry, writeProviderEntry } from '../../core/provider-config.ts';
import { baseLabel, withQuota } from './labels.ts';
import { providerEnvs } from './account-map.ts';
import { MembershipStore } from './membership.ts';
import { readLabels, setLabel } from './labels-file.ts';
import { migrateLegacyClaudeQuota } from './migrate.ts';
import { bundledClaudeUsageInstalled, discoverAccounts, isClaudeProvider } from './providers.ts';
import { QuotaLabelService } from './quota-labels.ts';
import { canResumeAgent, cli, ResumeService, timelineMessageText } from './resume.ts';

const ICON = 'server/vendor/paseo-0.15.0/claude-usage-source/icon.svg';

const emptySnapshot = (error: string): rpc.ClaudeAccountsSnapshot => ({
  enabled: false, accounts: [], quotaName: { enabled: false, lowestRemainingPct: null, autoResumeDefault: false, hiddenBuiltinSources: [] }, error,
});

async function lastTurnMessage(timeline: PaseoAgentTimelineHandle, turnId: string | null, startedAt: number | null): Promise<string> {
  let cursor: PaseoAgentTimelineRefetchOptions['cursor'];
  for (;;) {
    const page = await timeline.refetch({ direction: cursor ? 'before' : 'tail', cursor, limit: 100 });
    if (page.error || page.staleCursor) throw new Error('无法读取连续的轮次时间线');
    let reachedStart = false;
    for (let i = page.entries.length - 1; i >= 0; i--) {
      const entry = page.entries[i]!;
      if (startedAt !== null) {
        const timestamp = Date.parse(entry.timestamp);
        if (!Number.isFinite(timestamp)) continue;
        if (timestamp < startedAt) { reachedStart = true; continue; }
      }
      const text = timelineMessageText(entry.item);
      if (text === null) continue;
      if (turnId !== null && entry.turnId != null && entry.turnId !== turnId) {
        // 重载后只能看最后一条消息。它若明确属于其他轮次，就停止检查。
        if (startedAt === null) return '';
        continue;
      }
      return text;
    }
    if (reachedStart || !page.hasOlder || !page.startCursor) return '';
    cursor = page.startCursor;
  }
}

/**
 * Claude 账号额度：额度来源、额度耗尽后自动继续、登录续期、Provider 显示名称加额度、账号显示标签、
 * 跨用户查询，以及页面用的账号列表和设置。替代旧插件 claude-quota-resume。
 *
 * 旧插件仍启用时整个模块拒绝启动（跳过额度来源并报错）：来源 ID 重复会让整个实例停止，
 * 两处同时改写 Provider 显示名称并重复发送继续消息。
 */
export const claudeAccountsModule: Module<ClaudeAccountsSection> = {
  id: 'usage.claudeAccounts',
  label: 'Claude 账号额度',
  defaultEnabled: true,
  appliesTo: isMainInstance,
  config: { section: 'claudeAccounts', spec: { schema: ClaudeAccountsSectionSchema, fallback: CLAUDE_ACCOUNTS_FALLBACK } },
  register(context) {
    const { server, config, services } = context;
    const home = services.home;
    const directory = join(context.stateDirectory, 'quota');
    const labelsFile = join(context.baseDirectory, 'labels.json');
    const settings = createSettingsStore(join(directory, 'settings.json'), QuotaSettingsSchema, quotaDefaults(config));

    const legacy = legacyPluginStatus(home, config.legacyPluginId);
    if (legacy.enabled) {
      const message = `${legacy.problem ?? `旧插件 ${config.legacyPluginId} 仍启用`}，已跳过额度来源 ${config.sourceId} 和整个模块。先停用旧插件，再重载本插件。`;
      server.handle(rpc.claudeAccountsSnapshot, async () => emptySnapshot(message));
      const refuse = async () => { throw new Error(message); };
      server.handle(rpc.claudeAccountsConfigure, refuse);
      server.handle(rpc.claudeAccountsRename, refuse);
      server.handle(claudeMembershipList, refuse);
      server.handle(claudeMembershipSet, refuse);
      context.fail(new Error(message));
      return;
    }

    const migration = migrateLegacyClaudeQuota(config.legacyDirectory ?? join(home, config.legacyPluginId), directory, labelsFile);
    if (migration.report.copied.length || migration.labels.added) console.error(`[开发自动化·Claude 额度] 已复制旧状态：${migration.report.copied.join('、') || '无文件'}；并入标签 ${migration.labels.added} 条。旧文件未改动。`);

    // 自带的 Claude 额度插件只读默认账号。它在时本来源只补其他账号；它不在时本来源报告全部账号。
    const includeDefault = !bundledClaudeUsageInstalled();
    const membership = new MembershipStore(directory);
    const usage = new ContinuousUsage({ home, directory, renewal: config.renewal, membership });
    server.registerUsageSource?.({
      id: config.sourceId,
      label: includeDefault ? 'Claude' : 'Claude 其他账号',
      icon: ICON,
      input: continuityInput,
      discover: scope => discoverAccounts(scope, usage.discover, { includeDefault, labels: () => readLabels(labelsFile) }),
      fetch: usage.fetch,
    });

    const sources: ReadonlySet<string> = new Set(['claude', config.sourceId]);
    const canResume = async (agentId: string) => {
      const { client } = await services.daemon.ready();
      return canResumeAgent((await client.fetchAgent(agentId))?.agent ?? null);
    };
    const service = new ResumeService({ isClaudeProvider: id => isClaudeProvider(id), directory, sources, autoResumeDefault: () => settings.read().autoResumeDefault, canResume });
    server.handle(rpc.quotaRetryStatus, async ({ agentId, text, messageId, timestamp }, { paseo }) => {
      const enabled = service.isEnabled(agentId);
      const scheduledRetryAt = service.retryAt(agentId);
      const now = Date.now();
      const hasFallbackHint = scheduledRetryAt === null && rpc.parseQuotaResetAt(text, timestamp ?? now) !== null;
      if (scheduledRetryAt === null && !hasFallbackHint) return { retryAt: null, enabled };
      const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: 'tail', limit: 30 });
      const lastEntry = page.entries.at(-1);
      const last = lastEntry?.item;
      if (!last) return { retryAt: null, enabled };
      const lastTs = typeof lastEntry.timestamp === 'string' ? Date.parse(lastEntry.timestamp) : Number.NaN;
      const timestampMatches = timestamp === undefined || !Number.isFinite(lastTs) || Math.abs(lastTs - timestamp) <= 5_000;
      const matched = last.type === 'assistant_message'
        ? last.text === text && (messageId ? last.messageId === messageId : timestampMatches)
        : (last.type === 'error' || last.type === 'notification')
          ? !messageId && last.message === text && timestampMatches
          : false;
      if (!matched) return { retryAt: null, enabled };
      const currentRetryAt = service.retryAt(agentId);
      if (currentRetryAt !== null) return { retryAt: currentRetryAt, enabled: service.isEnabled(agentId) };
      const referenceNow = Number.isFinite(lastTs) ? lastTs : (timestamp ?? now);
      const parsedResetAt = rpc.parseQuotaResetAt(text, referenceNow);
      const fallbackRetryAt = parsedResetAt !== null && parsedResetAt + 30_000 > now ? parsedResetAt + 30_000 : null;
      return { retryAt: fallbackRetryAt, enabled: service.isEnabled(agentId) };
    });
    server.handle(rpc.quotaWaits, async () => ({ waits: service.waitStates() }));
    server.handle(rpc.quotaWaitStatus, async ({ agentId }) => ({ wait: service.waitState(agentId) }));
    server.handle(rpc.quotaSetAutoResume, async ({ agentId, enabled }) => {
      service.setEnabled(agentId, enabled);
      return { enabled: service.isEnabled(agentId) };
    });
    const removeStart = server.on?.('agent.turn_started', ({ agent, turnId }) => {
      if (isClaudeProvider(agent.provider)) service.turnStarted(agent.id, turnId);
    }) ?? (() => {});
    const removeArchive = server.on?.('agent.archived', async ({ agent }) => { await service.forget(agent.id); }) ?? (() => {});
    const removeEnd = server.on?.('agent.turn_ended', async (event, { paseo }) => {
      if (!isClaudeProvider(event.agent.provider)) return;
      try {
        await service.turnEnded(event.agent.id, event.turnId, async startedAt => {
          if (event.outcome.kind === 'canceled') return '';
          if (event.outcome.kind === 'failed') return event.outcome.error.message;
          try {
            return await lastTurnMessage(paseo.agents.ref(event.agent.id).timeline, event.turnId, startedAt);
          } catch {
            console.warn('无法读取 Claude 轮次时间线，未确认额度用尽。');
            return '';
          }
        });
      } catch (error) { console.warn('无法检查 Claude 会话：', String(error)); }
    });
    void service.start();
    // 选择 Agent 的列表没有插件扩展位置，所以把剩余额度写进 Provider 显示名称（默认功能，始终开启）。
    const labels = new QuotaLabelService({ discover: usage.discover, cached: key => usage.history.cached(key), home, sourceId: config.sourceId, enabled: true });
    labels.start();
    usage.start();

    // —— 页面用的 RPC ——
    const readProvidersRaw = (): Record<string, any> => JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).agents?.providers ?? {};
    const providersRaw = (): Record<string, any> => {
      try { return readProvidersRaw(); } catch { return {}; }
    };
    const membershipAccounts = () => {
      let providers: ReturnType<typeof readProvidersRaw>;
      try { providers = readProvidersRaw(); }
      catch { throw new Error('无法读取本机 Paseo 配置，请检查 config.json'); }
      const displayLabels = readLabels(labelsFile);
      const accounts = new Map<string, string>();
      for (const [id, env] of providerEnvs(home)) {
        if (id === 'claude' && !includeDefault) continue;
        const email = MembershipEmailSchema.safeParse(usage.membershipEmail(env));
        if (!email.success || accounts.has(email.data)) continue;
        const label = providers[id]?.label;
        accounts.set(email.data, displayLabels[email.data] || (typeof label === 'string' && baseLabel(label)) || (id === 'claude' ? 'Claude' : id));
      }
      return accounts;
    };
    server.handle(claudeMembershipList, async (): Promise<MembershipAccount[]> => {
      const entries = membership.read();
      const accounts = membershipAccounts();
      return [
        ...Array.from(accounts, ([email, label]) => ({ email, label, renewal: entries[email] ?? null })),
        ...Object.entries(entries).filter(([email]) => !accounts.has(email)).map(([email, renewal]) => ({ email, label: null, renewal })),
      ];
    });
    let stopped = false;
    server.handle(claudeMembershipSet, async ({ email, renewal }) => {
      if (stopped) throw new Error('Claude 账号额度模块已停止');
      if (renewal !== null && !membershipAccounts().has(email)) throw new Error('本机未发现此 Claude 账号，请刷新列表');
      membership.set(email, renewal);
      return renewal;
    });
    const baseEnv = () => { const env = { ...process.env }; delete env.CLAUDE_CONFIG_DIR; return env; };
    const providerEnv = (id: string): NodeJS.ProcessEnv => ({ ...baseEnv(), ...Object.fromEntries(Object.entries(providersRaw()[id]?.env ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === 'string')) });
    // 守护进程的 config.patch 只保存 enabled、additionalModels、paseoTools，不保存 extends、env、models、label：
    // 直接写 config.json（备份、原子写入、写后读回核对），再让 Paseo 重载。
    const writeProvider = (id: string, entry: Record<string, unknown>, backup: string | null) => {
      writeProviderEntry(home, id, entry);
      verifyProviderEntry(home, id, entry, backup);
    };
    const reloadProviders = async () => { await cli(['reload', '--json']); };
    const rewriteLabel = async (id: string, label: string) => {
      const backup = backupConfigFile(home);
      writeProvider(id, { label }, backup);
      await reloadProviders();
    };
    const snapshot = async (): Promise<rpc.ClaudeAccountsSnapshot> => {
      const accounts = await listAccounts({
        home, homeDirectory: homedir(), baseEnv: baseEnv(), labels: () => readLabels(labelsFile), quotas: labels.quotas(),
        needsLogin: env => usage.needsLogin(env), identityEmail: env => usage.identityEmail(env),
      });
      const known = accounts.map(account => account.remainingPct).filter((value): value is number => value !== null);
      const current = settings.read();
      return {
        enabled: true,
        accounts,
        quotaName: { enabled: true, lowestRemainingPct: known.length ? Math.min(...known) : null, autoResumeDefault: current.autoResumeDefault, hiddenBuiltinSources: bundledClaudeUsageInstalled() ? [] : ['claude-usage-source'] },
        error: [settings.error(), service.problem()].filter(Boolean).join('；') || null,
      };
    };
    server.handle(rpc.claudeAccountsSnapshot, snapshot);
    server.handle(rpc.claudeAccountsConfigure, async input => {
      settings.update(input);
      return snapshot();
    });
    server.handle(rpc.claudeAccountsRename, async ({ providerId, label, realEmail }) => {
      const provider = providersRaw()[providerId] ?? (providerId === 'claude' ? {} : undefined);
      if (!provider) throw new Error(`Provider ${providerId} 不存在`);
      const quota = labels.quotas().get(providerId) ?? null;
      const withName = (name: string) => withQuota(name, quota);
      if (realEmail !== undefined) {
        const real = realEmail.trim().toLowerCase();
        const hidden = usage.identityEmail(providerEnv(providerId));
        if (!hidden || !isAppleRelay(hidden)) throw new Error('这个账号不是 Apple 登录，不需要确认真实邮箱');
        setLabel(labelsFile, hidden, `${real}${APPLE_SUFFIX}`);
        await rewriteLabel(providerId, withName(`Claude · ${real}${APPLE_SUFFIX}`));
      }
      if (label !== undefined) await rewriteLabel(providerId, withName(label));
      return snapshot();
    });

    return async () => { stopped = true; removeStart(); removeArchive(); removeEnd(); service.stop(); await usage.stop(); await labels.stop(); };
  },
};
