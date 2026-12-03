/** 部署脚本的纯函数部分，便于测试。见 scripts/deploy.ts。 */
import { readdirSync, rmSync, statSync, type Dirent } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { MAIN_PLUGIN_ID, PROVIDER_PLUGIN_ID, type InstanceRole } from '../shared/instances.ts';
import { runningTurns, type AgentRow } from '../server/running-turns.ts';

export const DEFAULT_KEEP_BACKUPS = 3;

export type DeployRole = InstanceRole | 'compat';
export interface DeployOptions {
  role: DeployRole;
  changeRole: boolean;
  ref: string;
  target: string;
  reload: boolean;
  install: boolean;
  dryRun: boolean;
  host: string | null;
  paseo: string;
  keepBackups: number;
  /** 有重载或试运行时，记录会话，用于重载后的恢复。 */
  resumeInterrupted: boolean;
}

export const pluginIdFor = (role: DeployRole) => role === 'provider' ? PROVIDER_PLUGIN_ID : MAIN_PLUGIN_ID;

function parseKeepBackups(raw: string, source: string): number {
  if (!/^\d+$/.test(raw)) throw new Error(`${source} 必须是非负整数`);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) throw new Error(`${source} 必须是非负整数`);
  return parsed;
}

export function parseDeployArgs(argv: readonly string[], home: string, env: Readonly<Record<string, string | undefined>> = {}): DeployOptions {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (['--reload', '--install', '--dry-run', '--change-role', '--resume-interrupted'].includes(arg)) flags.add(arg);
    else if (['--role', '--ref', '--target', '--host', '--paseo', '--keep-backups'].includes(arg)) {
      const value = argv[++i];
      if (!value) throw new Error(`${arg} 缺少取值`);
      values.set(arg, value);
    } else throw new Error(`未知参数：${arg}`);
  }
  const role = values.get('--role');
  if (role !== 'main' && role !== 'provider' && role !== 'compat') throw new Error('--role 必须是 main、provider 或 compat');
  const ref = values.get('--ref');
  if (!ref) throw new Error('--ref 必填：要部署的标签或提交');
  const keepArg = values.get('--keep-backups');
  const keepEnv = env.PASEO_DEPLOY_KEEP_BACKUPS;
  const keepBackups = keepArg !== undefined
    ? parseKeepBackups(keepArg, '--keep-backups')
    : keepEnv !== undefined && keepEnv !== ''
      ? parseKeepBackups(keepEnv, 'PASEO_DEPLOY_KEEP_BACKUPS')
      : DEFAULT_KEEP_BACKUPS;
  if (flags.has('--resume-interrupted') && !flags.has('--reload') && !flags.has('--dry-run')) throw new Error('--resume-interrupted 要和 --reload 一起使用（试运行时可只加 --dry-run）');
  return {
    role, ref, changeRole: flags.has('--change-role'),
    target: values.get('--target') ?? join(home, '.paseo', 'local-plugins', pluginIdFor(role)),
    reload: flags.has('--reload'), install: flags.has('--install'), dryRun: flags.has('--dry-run'),
    host: values.get('--host') ?? null, paseo: values.get('--paseo') ?? 'paseo',
    keepBackups, resumeInterrupted: flags.has('--reload') || flags.has('--dry-run'),
  };
}

export const RESUME_PROMPT = '插件重载打断了上一轮，请从中断处继续。';

/**
 * 发一次继续消息的结果：
 * - sent：命令成功返回，输出确认已接收；
 * - not-sent：确定没送达：命令连不上守护进程，或守护进程回复没有接收这条消息；
 * - unknown：结果未知：请求已发出但等回复超时、连接中途断开，或输出读不懂。
 */
export type ResumeSend = 'sent' | 'not-sent' | 'unknown';
/** 一次发送。reason 是报错的第一行，不含消息内容。 */
export interface SendAttempt { result: ResumeSend; reason?: string }

/**
 * 每个记下的会话的处理结果：
 * - resumed：已发送，读回在运行；
 * - sent-not-running：已发送，读回期间未见运行（可能很快结束，也可能没收到）；
 * - not-sent：确定没送达，重发一次后仍确定没送达；
 * - unknown：发送结果未知，没有重发；
 * - provider-not-ready：重载后等待期内 Provider 没有恢复可用，不发送；
 * - still-running：重载后仍在运行，没有被打断，不发送；
 * - missing：重载后读不到这个会话，不发送；
 * - skipped：插件没有运行，不发送，留给人工处理；
 * - finished-before-reload：第一次记下时在运行，重载前再读时已自己结束本轮，不发送。
 */
export type ResumeOutcome = 'resumed' | 'sent-not-running' | 'not-sent' | 'unknown' | 'provider-not-ready' | 'still-running' | 'missing' | 'skipped' | 'finished-before-reload';
export interface ResumeResult { agent: AgentRow; outcome: ResumeOutcome; attempts?: SendAttempt[] }

export const RESUME_OUTCOME_TEXT: Record<ResumeOutcome, string> = {
  resumed: '已发送继续消息，读回已恢复运行',
  'sent-not-running': '已发送继续消息，读回期间未见运行，请人工查看',
  'not-sent': '继续消息确定没送达，重发一次仍没送达，请人工查看',
  unknown: '发送结果未知，没有重发，请人工查看',
  'provider-not-ready': 'Provider 在等待时间内没有恢复可用，未发送，请人工查看',
  'still-running': '重载后仍在运行，没有被打断，未发送',
  missing: '重载后读不到这个会话，未发送，请人工查看',
  skipped: '插件没有运行，未发送，请人工处理',
  'finished-before-reload': '重载前已自己结束本轮，未发送',
};

const SEND_RESULT_TEXT: Record<ResumeSend, string> = { sent: '已发送', 'not-sent': '确定没送达', unknown: '结果未知' };

/** 一个会话的发送记录，例如“第 1 次确定没送达（原因）；第 2 次已发送”。没有发送时返回空串。 */
export function describeAttempts(attempts: readonly SendAttempt[] | undefined): string {
  return (attempts ?? []).map((attempt, index) => `第 ${index + 1} 次${SEND_RESULT_TEXT[attempt.result]}${attempt.reason ? `（${attempt.reason}）` : ''}`).join('；');
}

/**
 * 重载命令前再读一次会话。只记下这时仍在运行的会话（包括第一次读取后才开始运行的）；
 * 第一次记下、这时已不在运行的会话是自己结束了本轮，不发继续消息。
 */
export function recheckBeforeReload(initial: readonly AgentRow[], current: readonly AgentRow[], providers: readonly string[]) {
  const recorded = runningTurns(current, providers);
  const still = new Set(recorded.map(agent => agent.id));
  return { recorded, finished: initial.filter(agent => !still.has(agent.id)) };
}

export type ActivationStep = 'resume' | 'check-schedules';

/** 新版本加载后按顺序要做的事：先让被打断的会话继续，再验收定时任务工作区模块。两件互不跳过。 */
export function postActivationSteps(input: { activated: boolean; pluginRunning: boolean; role: DeployRole; tracked: number }): ActivationStep[] {
  if (!input.activated) return [];
  const steps: ActivationStep[] = [];
  if (input.tracked) steps.push('resume');
  if (input.pluginRunning && input.role !== 'provider') steps.push('check-schedules');
  return steps;
}

/** 重载前记下的运行中会话，按重载后的读回分为：被打断（不在运行）、仍在运行、读不到。 */
export function splitAfterReload(recorded: readonly AgentRow[], after: readonly AgentRow[]) {
  const byId = new Map(after.map(agent => [agent.id, agent]));
  const interrupted: AgentRow[] = []; const stillRunning: AgentRow[] = []; const missing: AgentRow[] = [];
  for (const agent of recorded) {
    const now = byId.get(agent.id);
    if (!now) missing.push(agent);
    else if (now.status === 'running') stillRunning.push(agent);
    else interrupted.push(agent);
  }
  return { interrupted, stillRunning, missing };
}

/** `paseo agent send --no-wait --json` 成功返回时的输出。只有输出中的 agentId 与目标一致且状态表示已接收，才算已发送。 */
export function classifySendOutput(agentId: string, stdout: string | null): 'sent' | 'unknown' {
  if (stdout === null) return 'unknown';
  try {
    const parsed = JSON.parse(stdout) as { agentId?: unknown; status?: unknown };
    return parsed.agentId === agentId && ['sent', 'queued', 'delivered'].includes(String(parsed.status)) ? 'sent' : 'unknown';
  } catch { return 'unknown'; }
}

/** 连接守护进程阶段或参数检查的错误码：请求没有发出。 */
const NOT_SENT_CODES = new Set(['DAEMON_UNREACHABLE', 'AUTH_REQUIRED', 'AUTH_FAILED', 'TARGET_AMBIGUOUS', 'MISSING_AGENT_ID', 'MISSING_PROMPT', 'CONFLICTING_PROMPT_INPUT']);
/** 请求发出后没有拿到可用的回复：等回复超时、连接中途断开、回复格式不对。守护进程可能已接收。 */
const UNKNOWN_PATTERNS = [/Timeout waiting for message/i, /Transport closed/i, /client (is )?closed/i, /WebSocket closed/i, /socket was closed/i, /stream was closed/i, /validation fail/i];

/**
 * `paseo agent send --json` 失败时，标准错误中是 `{"error":{"code","message"}}`。
 * - 确定没送达：连接阶段的错误码；SEND_FAILED 中守护进程回复不接收（例如找不到会话）；连接没建立就超时；守护进程对这个请求回复错误（报错带 `requestType=`）。
 * - 结果未知：等回复超时、连接中途断开、回复格式不对、其他错误码，或报错读不懂。
 * 依据：Paseo 0.18.2 的守护进程把排队消息放进队列后才回复“已接收”；回复“不接收”时消息没有进入队列。
 */
export function classifySendError(stderr: string | null | undefined): SendAttempt {
  let error: { code?: unknown; message?: unknown } | undefined;
  try { error = (JSON.parse(stderr ?? '') as { error?: typeof error }).error; } catch { /* 读不懂，按结果未知 */ }
  if (!error || typeof error !== 'object') return { result: 'unknown', reason: '报错读不懂' };
  const code = typeof error.code === 'string' ? error.code : '';
  const message = typeof error.message === 'string' ? error.message.split('\n')[0]!.slice(0, 200) : '';
  const reason = [code, message].filter(Boolean).join('：') || '报错读不懂';
  if (NOT_SENT_CODES.has(code)) return { result: 'not-sent', reason };
  if (UNKNOWN_PATTERNS.some(pattern => pattern.test(message))) return { result: 'unknown', reason };
  if (code === 'SEND_FAILED' || message.includes('requestType=')) return { result: 'not-sent', reason };
  return { result: 'unknown', reason };
}

/** `paseo provider ls --json` 的一行。 */
export interface ProviderRow { provider: string; status: string }

export interface ResumePort {
  listAgents(): Promise<AgentRow[]>;
  listProviders(): Promise<ProviderRow[]>;
  /** 发一次消息。抛错时按结果未知处理。 */
  send(agentId: string, prompt: string): Promise<SendAttempt>;
  sleep(ms: number): Promise<void>;
}

export interface ResumeTiming { settleMs: number; readyMs: number; confirmMs: number; pollMs: number }
export const DEFAULT_RESUME_TIMING: ResumeTiming = { settleMs: 30_000, readyMs: 120_000, confirmMs: 60_000, pollMs: 2_000 };

const providerOf = (agent: AgentRow) => agent.provider.split('/')[0]!;

/**
 * 重载后 Provider 是否已恢复：状态为 available；或者重载前已读到它，当时就不是 available，现在回到同一个状态。
 * 有的 Provider 在 `paseo provider ls` 中长期显示 error，却能正常运行会话（2026-12-02 MacBook 的 Antigravity），
 * 只认 available 会白等到超时并跳过发送。重载前是 available 的，仍要等到 available。
 */
export function providerReady(row: ProviderRow, before: readonly ProviderRow[]): boolean {
  if (row.status === 'available') return true;
  const previous = before.find(item => item.provider === row.provider);
  return !!previous && previous.status !== 'available' && previous.status === row.status;
}

/**
 * 重载后让被打断的会话继续：
 * 1. 读回记下的会话，等它们不在运行（最多 settleMs）；到时仍在运行的不算被打断。
 * 2. 等被打断会话的 Provider 恢复到重载前的状态（最多 readyMs），见 providerReady。到时没有恢复的 Provider，其会话不发送。
 * 3. 被打断的会话各发一次 RESUME_PROMPT。确定没送达时，读回会话仍不在运行就重发一次；结果未知时不重发。
 * 4. 读回已发送的会话，最多等 confirmMs，看到运行即算已恢复。
 */
export async function resumeInterruptedAgents(recorded: readonly AgentRow[], port: ResumePort, timing: ResumeTiming = DEFAULT_RESUME_TIMING, before: readonly ProviderRow[] = []): Promise<ResumeResult[]> {
  if (!recorded.length) return [];
  let split = splitAfterReload(recorded, await port.listAgents());
  for (let waited = 0; split.stillRunning.length && waited < timing.settleMs; waited += timing.pollMs) {
    await port.sleep(timing.pollMs);
    split = splitAfterReload(recorded, await port.listAgents());
  }
  const results = new Map<string, ResumeResult>();
  for (const agent of split.stillRunning) results.set(agent.id, { agent, outcome: 'still-running' });
  for (const agent of split.missing) results.set(agent.id, { agent, outcome: 'missing' });

  const needed = new Set(split.interrupted.map(providerOf));
  const ready = new Set<string>();
  for (let waited = 0; needed.size; waited += timing.pollMs) {
    let rows: ProviderRow[] = [];
    try { rows = await port.listProviders(); } catch { /* 读不到时继续等 */ }
    for (const row of rows) if (needed.has(row.provider) && providerReady(row, before)) ready.add(row.provider);
    if (ready.size === needed.size || waited >= timing.readyMs) break;
    await port.sleep(timing.pollMs);
  }

  const sendOnce = async (agentId: string): Promise<SendAttempt> => {
    try { return await port.send(agentId, RESUME_PROMPT); }
    catch (error) { return { result: 'unknown', reason: error instanceof Error ? error.message.split('\n')[0] : String(error) }; }
  };
  const isRunning = async (agentId: string) => {
    try { return (await port.listAgents()).some(row => row.id === agentId && row.status === 'running'); }
    catch { return false; }
  };
  const sent = new Set<string>();
  for (const agent of split.interrupted) {
    if (!ready.has(providerOf(agent))) { results.set(agent.id, { agent, outcome: 'provider-not-ready' }); continue; }
    const attempts = [await sendOnce(agent.id)];
    if (attempts[0]!.result === 'not-sent') {
      await port.sleep(timing.pollMs);
      // 会话已在运行时说明消息其实到了，或别人已让它继续，不重发。
      if (await isRunning(agent.id)) { results.set(agent.id, { agent, outcome: 'resumed', attempts }); continue; }
      attempts.push(await sendOnce(agent.id));
    }
    const last = attempts[attempts.length - 1]!.result;
    if (last === 'sent') sent.add(agent.id);
    results.set(agent.id, { agent, outcome: last === 'sent' ? 'sent-not-running' : last, attempts });
  }
  for (let waited = 0; sent.size; waited += timing.pollMs) {
    for (const agent of await port.listAgents()) {
      if (sent.has(agent.id) && agent.status === 'running') { sent.delete(agent.id); results.set(agent.id, { ...results.get(agent.id)!, outcome: 'resumed' }); }
    }
    if (!sent.size || waited >= timing.confirmMs) break;
    await port.sleep(timing.pollMs);
  }
  return recorded.map(agent => results.get(agent.id)!);
}

/** 输出中的一个会话：标题、ID、Provider 和重载前状态。 */
export function describeAgent(agent: AgentRow): string {
  return `${agent.name ?? '（无标题）'}（ID ${agent.id}，${agent.provider}，${agent.status}）`;
}

export interface PruneBackupsResult {
  kept: string[];
  removed: string[];
  warnings: string[];
}

export interface PruneBackupsOps {
  readdir?: (dir: string) => Dirent[];
  stat?: (path: string) => { mtimeMs: number };
  remove?: (path: string) => void;
}

/** 按修改时间从新到旧保留最近 N 份 `<目录>.prev-*` 备份目录，其余删除。删除失败仅记警告。 */
export function prunePreviousBackups(target: string, keepBackups: number, ops?: PruneBackupsOps): PruneBackupsResult {
  if (!Number.isInteger(keepBackups) || keepBackups < 0) throw new Error('保留备份数量必须是非负整数');
  const resolvedTarget = resolve(target);
  const parent = dirname(resolvedTarget);
  const prefix = `${basename(resolvedTarget)}.prev-`;
  const readdir = ops?.readdir ?? ((dir: string) => readdirSync(dir, { withFileTypes: true }));
  const stat = ops?.stat ?? ((path: string) => statSync(path));
  const remove = ops?.remove ?? ((path: string) => rmSync(path, { recursive: true, force: true }));

  const warnings: string[] = [];
  let entries: Dirent[];
  try {
    entries = readdir(parent);
  } catch (error) {
    warnings.push(`扫描旧备份目录失败，已跳过清理 ${parent}：${error instanceof Error ? error.message : String(error)}`);
    return { kept: [], removed: [], warnings };
  }

  const candidates: { path: string; name: string; mtimeMs: number }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(prefix)) continue;
    const fullPath = join(parent, entry.name);
    try {
      const info = stat(fullPath);
      candidates.push({ path: fullPath, name: entry.name, mtimeMs: info.mtimeMs });
    } catch (error) {
      warnings.push(`读取旧备份时间失败，已保留 ${fullPath}：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  candidates.sort((a, b) => (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name));
  const kept = candidates.slice(0, keepBackups).map(item => item.path);
  const removed: string[] = [];
  for (const item of candidates.slice(keepBackups)) {
    try {
      remove(item.path);
      removed.push(item.path);
    } catch (error) {
      warnings.push(`删除旧备份失败，已跳过 ${item.path}：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { kept, removed, warnings };
}

/** 部署目录中的 shared/instance.ts。格式与仓库中的默认文件相同，只有取值不同。 */
export function roleFileContent(role: DeployRole): string {
  return `/**
 * 实例角色文件，由 scripts/deploy.ts 写入。不要手动修改；重新部署会覆盖。
 * 仓库中的同名文件取值为 null（兼容模式），见仓库版本中的说明。
 */
export const INSTANCE_ROLE: 'main' | 'provider' | null = ${role === 'compat' ? 'null' : `'${role}'`};
`;
}

export function readRoleFile(content: string | null): InstanceRole | null {
  if (content === null) return null;
  const match = content.match(/INSTANCE_ROLE\s*:[^=]*=\s*(?:'(main|provider)'|"(main|provider)"|(null))\s*;/);
  if (!match) throw new Error('无法识别部署目录的角色文件，请先检查');
  return (match[1] ?? match[2] ?? null) as InstanceRole | null;
}

/** 某个角色（null 为兼容模式）的实例注册了哪些 Provider。结尾 * 为前缀匹配。 */
export function providersHostedBy(role: DeployRole | null): string[] {
  if (role === 'main') return [];
  if (role === 'provider') return ['cloud-session', 'antigravity-*'];
  // 兼容模式：主实例同时托管云端会话和（打开模块时）Antigravity，重载前都要检查运行中的轮次。
  return ['cloud-session', 'antigravity-*'];
}

export function assertRoleChange(existing: InstanceRole | null, target: DeployRole, changeRole: boolean) {
  const current = existing ?? 'compat';
  if (current !== target && !changeRole) throw new Error(`部署目录现有角色为 ${current}，目标角色为 ${target}。请先确认；确认后使用 --change-role。`);
}

// 服务端（Antigravity 模块）也要用，放在 server/；插件包不能引入 scripts/ 下的文件。
export { runningTurns, type AgentRow } from '../server/running-turns.ts';
