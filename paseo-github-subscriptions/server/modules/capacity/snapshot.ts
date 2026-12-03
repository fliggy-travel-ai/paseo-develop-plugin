import type { DaemonClient } from '@getpaseo/client/internal/daemon-client';
import { capacityPeerLoad, capacityPeerLoadSchema, type CapacitySession } from '../../../shared/capacity.ts';
import type { HostRouter } from '../../core/hosts.ts';
import { calculate, stageTargets, targets, type Account, type Input, type Report } from './model.ts';
import type { CapacityConfig } from './config.ts';
import type { CapacitySamples } from './samples.ts';
import { collectLocalLoad, type LocalLoad } from './session-load.ts';
import { estimateCapacity, resetTime } from './stage-model.ts';
import { exportCapacityInput } from './replay.ts';
import type { CapacityReplay } from '../../../shared/capacity-replay.ts';

interface Options {
  mapping?: Map<string, string>;
  providers?: string[];
  hosts?: HostRouter;
  hostsExpected?: boolean;
  samples?: CapacitySamples;
  record?: boolean;
  load?: LocalLoad;
  warn?: (message: string) => void;
  now?: () => number;
  capture?: (input: CapacityReplay) => void;
}
type Shares = Record<string, string[]>;

async function gatherShared(hosts: HostRouter | undefined, local: LocalLoad, previous: Shares, hostsExpected = false) {
  const shared = new Map<string, CapacitySession[]>();
  const missing = new Set<string>();
  const shares: Shares = {};
  const keys = [...new Set(local.accounts.filter(account => account.verified).map(account => account.key))];
  let unobservedHosts = 0;
  let unresolved = local.accounts.some(account => !account.verified && account.sessions.length > 0);
  if (!hosts && !hostsExpected) return { shared, missing, shares, unobservedHosts, unresolved };
  const listed = await hosts?.hosts().catch(() => null);
  if (!listed) {
    for (const key of Object.values(previous).flat()) missing.add(key);
    return { shared, missing, shares: previous, unobservedHosts: 1, unresolved };
  }
  const remotes = listed.filter(host => host.id !== hosts!.selfId());
  const results = await Promise.all(remotes.map(async host => {
    if (!host.online || !keys.length) return { host, result: null };
    try {
      const payload = await hosts!.invokePlugin(host.id, capacityPeerLoad.name, { keys }, 5000);
      return { host, result: capacityPeerLoadSchema.parse(payload) };
    } catch { return { host, result: null }; }
  }));
  const check = new Set(keys);
  for (const { host, result } of results) {
    if (!result) {
      if (keys.length) unobservedHosts++;
      const known = previous[host.id] ?? [];
      shares[host.id] = known;
      for (const key of known) missing.add(key);
      continue;
    }
    const found = new Set<string>();
    for (const account of result.accounts) {
      if (!check.has(account.key)) continue;
      found.add(account.key);
      const all = shared.get(account.key) ?? [];
      all.push(...account.sessions.filter(session => session.hostId === host.id));
      shared.set(account.key, all);
    }
    if (result.unresolved) {
      unresolved = true;
      for (const key of previous[host.id] ?? []) {
        if (!found.has(key)) { missing.add(key); found.add(key); }
      }
    }
    shares[host.id] = [...found];
  }
  return { shared, missing, shares, unobservedHosts, unresolved };
}

function uniqueSessions(sessions: CapacitySession[]) {
  return [...new Map(sessions.map(session => [JSON.stringify([session.hostId, session.id]), session])).values()];
}

export async function snapshot(client: DaemonClient, home: string, config: CapacityConfig, sourceId = 'claude-accounts', options: Options = {}) {
  const { hosts, samples, record, warn } = options;
  const hostId = hosts?.selfId() ?? client.getLastServerInfoMessage?.()?.serverId ?? 'local';
  const inject = options.mapping && options.providers ? { mapping: options.mapping, providers: options.providers } : undefined;
  const [reports, local, catalog] = await Promise.all([
    client.listUsageReports(),
    options.load ?? collectLocalLoad(client, home, hostId, inject, config.algorithm === 'legacy'),
    !inject && config.algorithm !== 'legacy' ? client.getProvidersSnapshot().catch(() => null) : null,
  ]);
  const now = options.now?.() ?? Date.now();
  const legacyInputs = local.accounts.map((account): Input => {
    const report = account.reportKey ? reports.reports.filter(r => (r.sourceId === sourceId || r.sourceId === 'claude')
      && r.id === `${r.sourceId}:${account.reportKey}`).sort((a, b) => Date.parse(b.fetchedAt) - Date.parse(a.fetchedAt))[0] : undefined;
    const provider = account.provider;
    return { provider, report: report as Report | undefined, configuredTier: config.accounts[provider]?.tier,
      warmup: config.warmup.includes(provider), excluded: config.exclude.includes(provider), now, liveMaxAgeMinutes: config.liveMaxAgeMinutes,
      paceEnabled: config.pace, agents: account.legacy };
  });
  const legacy = legacyInputs.map(calculate);
  const replayLegacy = () => legacyInputs.map((input, index) => ({ key: local.accounts[index]!.key, input, canAdd: legacy[index]!.canAdd }));
  if (config.algorithm === 'legacy') {
    const result = { ...makeSnapshot(legacy, now, 'legacy'), comparison: undefined };
    options.capture?.(exportCapacityInput({ generatedAt: result.generatedAt, algorithm: 'legacy', comparison: null }, replayLegacy()));
    return result;
  }
  let storageFailed = samples?.failed ?? false;
  await samples?.ready(now).catch(() => { storageFailed = true; warn?.('容量采样记录不可读，保持原文件和旧算法'); });
  const { shared, missing, shares, unobservedHosts, unresolved } = await gatherShared(hosts, local, samples?.previousShares() ?? {}, options.hostsExpected);
  if (local.unknownStages) warn?.('容量会话包含未知阶段或状态，按中负载计入');

  const sessionsByKey = new Map<string, CapacitySession[]>();
  for (const account of local.accounts) {
    const sessions = sessionsByKey.get(account.key) ?? [...(shared.get(account.key) ?? [])];
    sessions.push(...account.sessions);
    sessionsByKey.set(account.key, sessions);
  }
  const stageInputs = legacy.map((account, index) => {
    const key = local.accounts[index]!.key;
    const sessions = uniqueSessions(sessionsByKey.get(key) ?? []);
    const missingPeer = missing.has(key);
    const history = account.tier ? samples?.history(key, account.tier, now) : undefined;
    return { key, sessions, missingPeer, ...history };
  });
  const extended = legacy.map((account, index) => {
    return { ...account, stage: estimateCapacity({ account, now, ...stageInputs[index]! }) };
  });
  if (samples && record && !storageFailed) {
    const samplesByKey = new Map<string, Parameters<CapacitySamples['record']>[1][number]>();
    for (const account of extended) {
      const { accountKey: key, sessions } = account.stage;
      const { tier, live, fiveHour, weekly } = account;
      const fetchedAt = Date.parse(account.fetchedAt ?? '');
      if (!live || !tier || !fiveHour || !weekly || missing.has(key)) continue;
      if ([fiveHour, weekly].some(window => resetTime(window) > 0 && resetTime(window) <= now)) continue;
      const previous = samplesByKey.get(key);
      if (!previous || previous.fetchedAt < fetchedAt) samplesByKey.set(key, {
        key, tier, fetchedAt, fiveHour, weekly,
        sessions: sessions.map(({ hostId, id, role, stage }) => ({ hostId, id, role, stage })),
      });
    }
    await samples.record(now, [...samplesByKey.values()], shares, warn ?? (() => {}))
      .then(() => { storageFailed = samples.failed; })
      .catch(() => { storageFailed = true; warn?.('容量采样保存失败，使用旧算法'); });
  }

  const ranked = stageTargets(extended, '');
  const rankByKey = new Map<string, number>();
  const maxByKey = new Map<string, number>();
  for (const account of ranked) {
    const key = account.stage!.accountKey;
    if (!rankByKey.has(key)) rankByKey.set(key, rankByKey.size + 1);
    maxByKey.set(key, Math.max(maxByKey.get(key) ?? 0, account.stage!.canAddByStage.heavy));
  }
  const allocationAlgorithm: NonNullable<Account['allocationAlgorithm']> = config.algorithm === 'stage' && !storageFailed ? 'stage' : 'legacy';
  const accounts = extended.map(account => {
    const { stage } = account;
    stage.rank = stage.canAddByStage.heavy ? rankByKey.get(stage.accountKey) ?? null : null;
    const localMains = stage.sessions.filter(session => session.role === 'main' && session.hostId === hostId && session.provider === account.provider);
    const active = allocationAlgorithm === 'stage' ? {
      canAdd: stage.canAddByStage.heavy,
      effectiveCap: stage.sessions.length + stage.canAddByStage.heavy,
      load: { total: stage.sessions.length, running: stage.sessions.filter(session => session.status === 'running').length, agentIds: localMains.map(session => session.id) },
    } : {};
    return { ...account, ...active, allocationAlgorithm, canAddByStage: stage.canAddByStage, canAddLight: stage.canAddByStage.light,
      fiveHour: stage.fiveHour, weekly: stage.weekly, rank: stage.rank, rankingReason: stage.reason, constraints: stage.constraints, sessions: stage.sessions } satisfies Account & Record<string, unknown>;
  });
  const stageTotal = [...maxByKey.values()].reduce((sum, count) => sum + count, 0);
  const rows = accounts.map(account => ({
    provider: account.provider, accountKey: account.stage.accountKey as string | null, rank: account.rank, reason: account.rankingReason,
    canAdd: account.canAddByStage.heavy, canAddLight: account.canAddLight,
    fiveHourRemainingPct: account.fiveHour?.remainingPct ?? null, weeklyRemainingPct: account.weekly?.remainingPct ?? null,
    fiveHourGapPctPerHour: account.fiveHour?.gapPctPerHour ?? null, weeklyGapPctPerHour: account.weekly?.gapPctPerHour ?? null,
  }));
  const managed = new Set(accounts.map(account => account.provider));
  for (const entry of catalog?.entries ?? []) {
    if (managed.has(entry.provider)) continue;
    rows.push({
      provider: entry.provider, accountKey: null, rank: null, reason: '未纳入 Claude 容量模型', canAdd: 0, canAddLight: 0,
      fiveHourRemainingPct: null, weeklyRemainingPct: null, fiveHourGapPctPerHour: null, weeklyGapPctPerHour: null,
    });
  }
  rows.sort((a, b) => (a.rank ?? Infinity) - (b.rank ?? Infinity) || b.canAddLight - a.canAddLight || a.provider.localeCompare(b.provider));
  const recommendedProvider: string | null = ranked[0]?.provider ?? null;
  const managedAccounts = extended.filter(account => !config.exclude.includes(account.provider));
  const usable = managedAccounts.filter(account => account.live && account.stage.fiveHour?.hoursToReset && account.stage.weekly?.hoursToReset);
  const complete = !unobservedHosts && !unresolved && !storageFailed && catalog !== null
    && managedAccounts.length > 0 && usable.length === managedAccounts.length;
  const result = {
    ...makeSnapshot(accounts, now, allocationAlgorithm === 'stage' ? 'stage' : 'shadow'),
    ...(allocationAlgorithm === 'stage' ? { totalCanAdd: stageTotal } : {}),
    comparison: { totalCanAdd: stageTotal, recommendedProvider, complete,
      unobservedHosts, rows },
  };
  options.capture?.(exportCapacityInput({ generatedAt: result.generatedAt, algorithm: result.algorithm, comparison: { complete, unobservedHosts } }, replayLegacy(),
    extended.map(({ stage }, index) => ({ input: stageInputs[index]!, result: stage }))));
  return result;
}

function makeSnapshot<A extends Account>(accounts: A[], now: number, algorithm: CapacityConfig['algorithm']) {
  const recommendedProvider: string | null = targets(accounts, '')[0]?.provider ?? null;
  return {
    generatedAt: new Date(now).toISOString(),
    totalCanAdd: accounts.reduce((sum, account) => sum + account.canAdd, 0),
    recommendedProvider,
    accounts,
    excluded: accounts.flatMap(({ provider, reason }) => reason ? [{ provider, reason }] : []),
    algorithm,
  };
}
