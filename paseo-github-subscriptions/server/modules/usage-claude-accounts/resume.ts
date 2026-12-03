import { measureTask } from '../../core/call-timing.ts';
import { execFile } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { parseQuotaResetAt, type QuotaWait } from "../../../shared/claude-accounts.ts";

const exec = promisify(execFile);
const GRACE_MS = 30_000;
const PROMPT = "额度已恢复。请先检查会话进度和当前工作状态，然后继续完成未完成的任务。若任务已经完成，请不要重复操作。";
type Report = { fetchedAt?: string; sourceId?: string; report?: { status?: string; windows?: { id?: string; usedPct?: number | null; remainingPct?: number | null; resetsAt?: string | null }[] } };
type Snapshot = { Id: string; Status: string; Archived: boolean; UpdatedAt: string; PendingPermissions?: unknown[] };
type Job = { agentId: string; resetAt: number; updatedAt: string; phase: "pending" | "sending" };
/** 已识别额度用尽、还没有排上继续任务的会话。hintResetAt 来自消息原文的“resets …”，只作倒计时参考，不触发发送。 */
export type Detection = { agentId: string; detectedAt: number; hintResetAt: number | null };
/** 补查最多 72 次、每次间隔 5 分钟；再留 10 分钟余量。超过后检测记录失效。 */
const DETECTION_TTL_MS = 6 * 60 * 60 * 1000 + 10 * 60_000;
/** 消息原文给出的重置时间只接受检测后 6 小时内的值，避免把已过的“resets 2am”算成次日。 */
const HINT_HORIZON_MS = 6 * 60 * 60 * 1000;

/**
 * 按会话推导额度等待状态，供输入框上方的标签和弹出层使用。返回 null 表示不显示标签。
 * - 有待发送任务：重置前为 waiting。到期后自动继续开着为 resuming；关着为 recovered，标签保留，
 *   用户开启后由下一次 tick（30 秒内）继续。新轮次运行期间保留原任务和标签。
 * - 正在发送：resuming，发送完成后任务删除。
 * - 只有检测记录：有原文重置时间且未到时为 estimated（只是预计恢复时间），否则为 checking。
 */
export function deriveQuotaWait(input: { agentId: string; job: Job | undefined; detection: Detection | undefined; autoResume: boolean; now: number }): QuotaWait | null {
  const { agentId, job, detection, autoResume, now } = input;
  if (job) {
    if (job.phase === "sending") return { agentId, phase: "resuming", retryAt: null, autoResume };
    const retryAt = job.resetAt + GRACE_MS;
    if (now < retryAt) return { agentId, phase: "waiting", retryAt, autoResume };
    return { agentId, phase: autoResume ? "resuming" : "recovered", retryAt, autoResume };
  }
  if (!detection || now - detection.detectedAt > DETECTION_TTL_MS) return null;
  const hinted = detection.hintResetAt === null ? null : detection.hintResetAt + GRACE_MS;
  if (hinted !== null && now < hinted) return { agentId, phase: "estimated", retryAt: hinted, autoResume };
  return { agentId, phase: "checking", retryAt: null, autoResume };
}
// "claude" is Paseo's bundled source (default login); "claude-accounts" is this module's default source ID.
export const DEFAULT_CLAUDE_SOURCES: ReadonlySet<string> = new Set(["claude", "claude-accounts"]);

export function isQuotaError(text: string): boolean {
  return /(?:you(?:'|’)ve hit your (?:(?:session|usage|5.hour) )?limit|(?:session|5.hour|usage) (?:limit|quota) (?:reached|exceeded)|usage_limit_reached)/i.test(text);
}

type TimelineItem = { type: string; text?: string; message?: string };
export function timelineMessageText(item: TimelineItem): string | null {
  if (item.type === "assistant_message") return item.text ?? "";
  if (item.type === "error" || item.type === "notification") return item.message ?? "";
  return null;
}

export function findReset(reports: Report[], now: number, sources: ReadonlySet<string> = DEFAULT_CLAUDE_SOURCES): number | null {
  const matches = reports.filter(r => sources.has(r.sourceId ?? "") && r.report?.status === "available");
  if (matches.length !== 1) return null;
  const windows = matches[0].report?.windows?.filter(w => w.id === "five_hour") ?? [];
  if (windows.length !== 1) return null;
  const w = windows[0];
  if (!((w.usedPct != null && w.usedPct >= 100) || (w.remainingPct != null && w.remainingPct <= 0))) return null;
  const reset = Date.parse(w.resetsAt ?? "");
  return Number.isFinite(reset) && reset > now && reset <= now + 6 * 60 * 60 * 1000 ? reset : null;
}

/** 扣除底层最长五分钟缓存年龄后，仍须晚于额度错误。历史快照不参与。 */
export function quotaRecovered(reports: Report[], detectedAt: number, sources = DEFAULT_CLAUDE_SOURCES): boolean {
  const matches = reports.filter(r => sources.has(r.sourceId ?? "") && r.report?.status === "available");
  if (matches.length !== 1 || !(Date.parse(matches[0].fetchedAt ?? "") > detectedAt + 5 * 60_000)) return false;
  const windows = matches[0].report?.windows ?? [];
  const remaining = (w: typeof windows[number]) => w.usedPct != null ? w.usedPct < 100 : w.remainingPct != null && w.remainingPct > 0;
  return windows.some(w => w.id === "five_hour" && remaining(w)) && windows.every(remaining);
}

function cliPath(): string {
  return process.env.PASEO_CLI || (process.platform === "darwin" ? "/Applications/Paseo.app/Contents/Resources/bin/paseo" : "paseo");
}
export async function cli(args: string[]): Promise<string> {
  const { stdout } = await exec(cliPath(), args, { timeout: 25_000, maxBuffer: 4 * 1024 * 1024, env: process.env });
  return stdout;
}

async function lastLoggedMessage(agentId: string): Promise<string> {
  // --tail 计算所有条目。若末尾连续出现工具等条目，扩大范围以找到最后一条消息。
  for (let limit = 100; ; limit *= 2) {
    const { items } = JSON.parse(await cli(["logs", agentId, "--tail", String(limit), "--json"])) as { items: TimelineItem[] };
    if (!Array.isArray(items)) throw new Error("会话日志格式无效");
    for (let i = items.length - 1; i >= 0; i--) {
      const text = timelineMessageText(items[i]!);
      if (text !== null) return text;
    }
    if (items.length < limit) return "";
  }
}

export const MIGRATION_SUCCESSOR_LABEL = "dsh.migration-successor";
export const MIGRATION_STATE_LABEL = "dsh.migration-state";
export type ResumeAgentView = { archivedAt?: string | null; status?: string | null; labels?: Record<string, string> | null } | null | undefined;
export function canResumeAgent(agent: ResumeAgentView): boolean {
  if (!agent || agent.archivedAt || agent.status === "closed") return false;
  const labels = agent.labels ?? {};
  if (labels[MIGRATION_SUCCESSOR_LABEL]?.trim()) return false;
  return labels[MIGRATION_STATE_LABEL] !== "needs_review";
}

export class ResumeService {
  private readonly isClaudeProvider: (id: string) => boolean;
  private readonly sources: ReadonlySet<string>;
  /** The global default for sessions the user has not decided on (new sessions). */
  private readonly autoResumeDefault: () => boolean;
  private readonly canResume: (agentId: string) => Promise<boolean>;
  constructor(options: { isClaudeProvider?: (id: string) => boolean; directory?: string; sources?: ReadonlySet<string>; autoResumeDefault?: () => boolean; canResume?: (agentId: string) => Promise<boolean> } = {}) {
    this.isClaudeProvider = options.isClaudeProvider ?? (id => id === "claude");
    this.canResume = options.canResume ?? (async () => true);
    this.sources = options.sources ?? DEFAULT_CLAUDE_SOURCES;
    this.autoResumeDefault = options.autoResumeDefault ?? (() => false);
    this.directory = options.directory ?? join(process.env.PASEO_HOME || join(homedir(), ".paseo"), "claude-quota-resume");
    this.path = join(this.directory, "jobs.json");
    this.enabledPath = join(this.directory, "enabled-agents.json");
    this.disabledPath = join(this.directory, "disabled-agents.json");
    this.detectionsPath = join(this.directory, "detections.json");
  }
  private jobs = new Map<string, Job>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private processing = new Set<string>();
  private checks = new Map<string, { at: number; text: string; generation: number; attempts: number; detectedAt: number }>();
  private generations = new Map<string, number>();
  private runningTurns = new Map<string, { id: string | null; startedAt: number }>();
  private readonly directory: string;
  private readonly path: string;
  // 单独保存用户选择。任务结束后，用户选择仍有效。
  private readonly enabledPath: string;
  // Sessions the user opted out of. Only matters when the global default is on.
  private readonly disabledPath: string;
  private enabled = new Set<string>();
  // Quota stops seen but not yet scheduled, so the composer pill does not depend on the message text.
  private readonly detectionsPath: string;
  private detections = new Map<string, Detection>();
  /** 读不出内容的状态文件。不覆盖原文件，依赖它的写操作停止。 */
  private readonly broken = new Set<string>();
  /** 正在检查的次数，按会话计。重启后清理旧检测记录时跳过正在检查的会话。 */
  private considering = new Map<string, number>();
  private disabled = new Set<string>();
  private stopped = false;
  /** 列出会话失败时为 true，下一次 tick 重新扫描。 */
  private rescanPending = false;
  private scanning = false;

  async start() {
    try {
      const saved = JSON.parse(readFileSync(this.path, "utf8"));
      if (!Array.isArray(saved)) throw new Error("invalid jobs file");
      for (const job of saved) {
        if (typeof job.agentId === "string" && typeof job.resetAt === "number" && typeof job.updatedAt === "string" && job.phase === "pending") this.jobs.set(job.agentId, job);
        else if (job.phase === "sending") console.warn("上次发送结果未知，已停止自动重试：", job.agentId);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.jobs.clear();
        this.broken.add(this.path);
        console.error("待恢复任务文件 jobs.json 已损坏，保留原文件，自动继续已停止：", String(error));
      }
    }
    try {
      const saved = JSON.parse(readFileSync(this.enabledPath, "utf8"));
      if (!Array.isArray(saved)) throw new Error("invalid enabled file");
      for (const id of saved) if (typeof id === "string") this.enabled.add(id);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.enabled.clear();
        this.broken.add(this.enabledPath);
        console.error("enabled-agents.json 已损坏，保留原文件，不保存自动继续选择：", String(error));
      }
    }
    try {
      const saved = JSON.parse(readFileSync(this.disabledPath, "utf8"));
      if (!Array.isArray(saved)) throw new Error("invalid disabled file");
      for (const id of saved) if (typeof id === "string") this.disabled.add(id);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.disabled.clear();
        this.broken.add(this.disabledPath);
        console.error("disabled-agents.json 已损坏，保留原文件，不保存自动继续选择：", String(error));
      }
    }
    try {
      const saved = JSON.parse(readFileSync(this.detectionsPath, "utf8"));
      if (!Array.isArray(saved)) throw new Error("invalid detections file");
      for (const entry of saved) {
        if (typeof entry?.agentId !== "string" || typeof entry.detectedAt !== "number" || !(entry.hintResetAt === null || typeof entry.hintResetAt === "number")) continue;
        if (Date.now() - entry.detectedAt > DETECTION_TTL_MS) continue;
        this.detections.set(entry.agentId, { agentId: entry.agentId, detectedAt: entry.detectedAt, hintResetAt: entry.hintResetAt });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.detections.clear();
        this.broken.add(this.detectionsPath);
        console.error("额度检测记录文件已损坏，保留原文件，本次只在内存中记录：", String(error));
      }
    }
    if (this.stopped) return;
    this.timer = setInterval(() => void measureTask('resume-after-quota-reset', () => this.tick()), 30_000);
    this.timer.unref?.();
    await Promise.all([this.tick(), this.scanExisting()]);
  }
  /** 停止后不再写状态目录，也不再发送。正在进行的检查结束后只改内存。 */
  stop() { this.stopped = true; if (this.timer) { clearInterval(this.timer); this.timer = null; } }
  /** 状态文件损坏等需要人工处理的问题，供设置页显示；没有时为 null。 */
  problem(): string | null {
    const names = [this.path, this.enabledPath, this.disabledPath, this.detectionsPath].filter(path => this.broken.has(path)).map(path => path.split("/").pop());
    if (!names.length) return null;
    const stops = this.broken.has(this.path) ? "自动继续已停止" : this.broken.has(this.enabledPath) || this.broken.has(this.disabledPath) ? "不能保存自动继续选择" : "检测记录只在内存中保存";
    return `额度续期状态文件已损坏（${names.join("、")}），已保留原文件，${stops}。修复或移走文件后重载插件。`;
  }
  retryAt(agentId: string): number | null {
    const job = this.jobs.get(agentId);
    return job?.phase === "pending" ? job.resetAt + GRACE_MS : null;
  }
  /** 按会话的额度等待状态；null 表示不在等额度。jobs.json 损坏时自动继续已停止，不显示标签。 */
  waitState(agentId: string, now = Date.now()): QuotaWait | null {
    if (this.broken.has(this.path)) return null;
    return deriveQuotaWait({ agentId, job: this.jobs.get(agentId), detection: this.detections.get(agentId), autoResume: this.isEnabled(agentId), now });
  }
  /** 所有在等额度的会话。 */
  waitStates(now = Date.now()): QuotaWait[] {
    const ids = new Set([...this.jobs.keys(), ...this.detections.keys()]);
    return [...ids].map(id => this.waitState(id, now)).filter((wait): wait is QuotaWait => wait !== null);
  }
  /** An explicit choice wins; otherwise the global default applies. */
  isEnabled(agentId: string): boolean {
    return this.enabled.has(agentId) || (this.autoResumeDefault() && !this.disabled.has(agentId));
  }
  private write(path: string, value: unknown) {
    if (this.stopped) throw new Error("额度续期已停止，不再写状态文件");
    if (this.broken.has(path)) throw new Error(`${path.split("/").pop()} 已损坏，保留原文件，未写入`);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const temp = `${path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
    renameSync(temp, path);
  }
  /** 停止后或 jobs.json 损坏时不写；这两种情况下不会再排任务或发送。 */
  private save() {
    if (this.stopped || this.broken.has(this.path)) return;
    this.write(this.path, [...this.jobs.values()]);
  }
  private saveDetections() {
    if (this.broken.has(this.detectionsPath) || this.stopped) return;
    try { this.write(this.detectionsPath, [...this.detections.values()]); }
    catch (error) { console.warn("无法保存额度检测记录：", String(error)); }
  }
  private recordDetection(agentId: string, text: string, detectedAt: number) {
    const parsed = parseQuotaResetAt(text, detectedAt);
    const hintResetAt = parsed !== null && parsed - detectedAt <= HINT_HORIZON_MS ? parsed : null;
    const existing = this.detections.get(agentId);
    if (existing && (existing.hintResetAt !== null || hintResetAt === null)) return;
    this.detections.set(agentId, { agentId, detectedAt: existing?.detectedAt ?? detectedAt, hintResetAt });
    this.saveDetections();
  }
  private clearDetection(agentId: string) {
    if (this.detections.delete(agentId)) this.saveDetections();
  }
  // The job stays while disabled: it keeps the card visible, and re-enabling needs no new scan.
  /** 保存会话选择。停止后或选择文件损坏时抛出，内存中的选择不变。 */
  setEnabled(agentId: string, enabled: boolean) {
    if (this.stopped) throw new Error("额度续期已停止，未保存");
    if (this.broken.has(this.enabledPath) || this.broken.has(this.disabledPath)) throw new Error("自动继续选择文件已损坏，保留原文件，未保存");
    const changed = enabled !== this.isEnabled(agentId);
    const before = { enabled: new Set(this.enabled), disabled: new Set(this.disabled) };
    // Record the choice even when it equals the current default, so a later change of the default keeps it.
    if (enabled) { this.enabled.add(agentId); this.disabled.delete(agentId); } else { this.enabled.delete(agentId); this.disabled.add(agentId); }
    try {
      this.write(this.enabledPath, [...this.enabled]);
      this.write(this.disabledPath, [...this.disabled]);
    } catch (error) {
      this.enabled = before.enabled;
      this.disabled = before.disabled;
      throw error;
    }
    if (changed) console.info(enabled ? "已开启自动继续：" : "已关闭自动继续：", agentId);
  }
  /** Sessions with an explicit choice, for the settings page. */
  explicitCounts(): { enabled: number; disabled: number } { return { enabled: this.enabled.size, disabled: this.disabled.size }; }
  pendingCount(): number { return [...this.jobs.values()].filter(job => job.phase === "pending").length; }
  private generation(agentId: string): number { return this.generations.get(agentId) ?? 0; }
  private invalidateCheck(agentId: string) {
    this.checks.delete(agentId);
    this.generations.set(agentId, this.generation(agentId) + 1);
  }
  turnStarted(agentId: string, turnId: string | null) {
    if (this.stopped) return;
    this.runningTurns.set(agentId, { id: turnId, startedAt: Date.now() });
    this.invalidateCheck(agentId);
    if (!this.jobs.has(agentId)) this.clearDetection(agentId);
  }
  async turnEnded(agentId: string, turnId: string | null, readText: (startedAt: number | null) => Promise<string>) {
    if (this.stopped) return;
    const turn = this.runningTurns.get(agentId);
    if (turn && turn.id !== turnId) return;
    const generation = this.generation(agentId);
    const endedAt = Date.now();
    try {
      const text = await readText(turn?.startedAt ?? null);
      if (this.stopped || this.generation(agentId) !== generation) return;
      // 重载后可能只收到轮次结束。没有本轮开始标记时，旧任务仍用原快照做发送前核对。
      if (!turn) { await this.consider(agentId, text); return; }
      const job = this.jobs.get(agentId);
      if (job?.phase === "pending" && endedAt < job.resetAt && isQuotaError(text)) {
        const snap = JSON.parse(await cli(["inspect", agentId, "--json"])) as Snapshot;
        if (this.stopped || this.generation(agentId) !== generation || this.jobs.get(agentId) !== job) return;
        if (snap.Id === agentId && !snap.Archived && ["idle", "error"].includes(snap.Status) && snap.UpdatedAt && !snap.PendingPermissions?.length) {
          this.jobs.set(agentId, { ...job, updatedAt: snap.UpdatedAt });
          try { this.save(); }
          catch (error) { this.jobs.set(agentId, job); throw error; }
        }
        return;
      }
      this.cancel(agentId);
      await this.consider(agentId, text);
    } finally {
      if (this.generation(agentId) === generation) this.runningTurns.delete(agentId);
    }
  }
  cancel(agentId: string) {
    this.invalidateCheck(agentId);
    this.runningTurns.delete(agentId);
    if (this.jobs.delete(agentId)) { this.save(); console.info("已取消待恢复任务：", agentId); }
    this.clearDetection(agentId);
  }
  async forget(agentId: string) {
    this.cancel(agentId);
    if (this.stopped || this.broken.has(this.enabledPath) || this.broken.has(this.disabledPath)) return;
    const known = this.enabled.delete(agentId) || this.disabled.delete(agentId);
    if (!known) return;
    try {
      this.write(this.enabledPath, [...this.enabled]);
      this.write(this.disabledPath, [...this.disabled]);
      console.info("已清除自动继续选择：", agentId);
    } catch (error) { console.warn("无法清除自动继续选择：", agentId, String(error)); }
  }
  async consider(agentId: string, text: string, attempts = 0, detectedAt = Date.now()) {
    if (this.jobs.has(agentId) || this.runningTurns.has(agentId) || this.stopped) return;
    // jobs.json 损坏时不记录、不排任务：排上的任务无法保存，发送前也无法记下“正在发送”。
    if (this.broken.has(this.path)) return;
    if (!isQuotaError(text)) return;
    const generation = this.generation(agentId);
    this.recordDetection(agentId, text, detectedAt);
    this.considering.set(agentId, (this.considering.get(agentId) ?? 0) + 1);
    try {
      await this.schedule(agentId, text, attempts, detectedAt, generation);
    } finally {
      const left = (this.considering.get(agentId) ?? 1) - 1;
      if (left > 0) this.considering.set(agentId, left); else this.considering.delete(agentId);
      // 既没排上任务也不再补查：不在等额度（会话已继续、已迁移或补查次数用完）。
      // 新轮次接管检测记录，旧检查不能清除它。
      const current = generation === this.generation(agentId);
      if (current && left === 0 && !this.jobs.has(agentId) && !this.checks.has(agentId)) this.clearDetection(agentId);
    }
  }
  private async schedule(agentId: string, text: string, attempts: number, detectedAt: number, generation: number) {
    try {
      const reports = JSON.parse(await cli(["usage", "--agent", agentId, "--json"])) as Report[];
      const resetAt = findReset(reports, Date.now(), this.sources)
        ?? (attempts > 0 && quotaRecovered(reports, detectedAt, this.sources) ? Date.now() : null);
      if (this.stopped || generation !== this.generation(agentId)) return;
      if (!resetAt && attempts < 72) {
        // 首次命中额度上限时缓存可能仍未耗尽；缓存到期后补查；最多六小时，不绕过接口冷却。
        this.checks.set(agentId, { at: Date.now() + 5 * 60_000, text, generation, detectedAt, attempts: attempts + 1 });
      }
      if (!resetAt) { console.warn("未确认该会话的 5 小时额度重置时间，未安排自动继续：", agentId); return; }
      const snap = JSON.parse(await cli(["inspect", agentId, "--json"])) as Snapshot;
      if (this.stopped || generation !== this.generation(agentId)) return;
      if (snap.Id !== agentId || snap.Archived || !["idle", "error"].includes(snap.Status) || !snap.UpdatedAt || snap.PendingPermissions?.length) return;
      if (!await this.canResume(agentId)) { console.info("会话已迁移、待审或已归档，不安排自动继续：", agentId); return; }
      if (this.stopped || generation !== this.generation(agentId) || this.jobs.has(agentId)) return;
      this.jobs.set(agentId, { agentId, resetAt, updatedAt: snap.UpdatedAt, phase: "pending" });
      this.save();
      console.info(this.isEnabled(agentId) ? "已安排额度恢复后继续：" : "检测到额度耗尽，自动继续未开启，已记录重置时间：", agentId, new Date(resetAt + GRACE_MS).toISOString());
    } catch (error) {
      if (attempts < 72 && !this.stopped && generation === this.generation(agentId)) {
        this.checks.set(agentId, { at: Date.now() + 5 * 60_000, text, generation, detectedAt, attempts: attempts + 1 });
      }
      console.warn("无法安排自动继续：", agentId, String(error));
    }
  }
  /**
   * 启动时检查已有会话。列出会话失败时，下一次 tick 重试；成功后清理已不在等额度的旧检测记录。
   * 单个会话检查失败时保留它的检测记录，直到补查期限结束。
   */
  private async scanExisting() {
    if (this.scanning || this.stopped || this.broken.has(this.path)) return;
    this.scanning = true;
    try {
      let agents: { id: string; provider: string; status: string }[];
      try {
        agents = JSON.parse(await cli(["ls", "--global", "--background", "--json"]));
        if (!Array.isArray(agents)) throw new Error("会话列表格式无效");
      } catch (error) {
        this.rescanPending = !this.stopped;
        console.warn("无法列出已有 Claude 会话，下次检查时重试：", String(error));
        return;
      }
      this.rescanPending = false;
      const unchecked = new Set<string>();
      for (const agent of agents) {
        if (this.stopped) return;
        if (!this.isClaudeProvider(agent.provider?.split("/")[0] ?? "") || !["idle", "error"].includes(agent.status) || this.jobs.has(agent.id) || this.runningTurns.has(agent.id)) continue;
        const generation = this.generation(agent.id);
        try {
          const snapshot = JSON.parse(await cli(["inspect", agent.id, "--json"])) as Snapshot;
          if (!snapshot.UpdatedAt || Date.now() - Date.parse(snapshot.UpdatedAt) > 5 * 60 * 60 * 1000) continue;
          const tail = await lastLoggedMessage(agent.id);
          if (this.generation(agent.id) === generation) await this.consider(agent.id, tail);
        } catch (error) {
          unchecked.add(agent.id);
          console.warn("无法检查已有会话：", agent.id, String(error));
        }
      }
      // 重启前留下、重启后已不在等额度的检测记录（会话已在运行或已过期）不再显示。
      for (const id of [...this.detections.keys()]) {
        if (!unchecked.has(id) && !this.jobs.has(id) && !this.checks.has(id) && !this.considering.has(id)) this.clearDetection(id);
      }
    } finally { this.scanning = false; }
  }
  async tick() {
    const pending: Promise<void>[] = [];
    if (this.rescanPending && !this.stopped) {
      this.rescanPending = false;
      pending.push(this.scanExisting());
    }
    for (const [id, check] of this.checks) {
      if (this.stopped || Date.now() < check.at) continue;
      this.checks.delete(id);
      if (check.generation === this.generation(id)) pending.push(this.consider(id, check.text, check.attempts, check.detectedAt));
    }
    for (const job of this.jobs.values()) {
      if (this.stopped || job.phase !== "pending" || this.runningTurns.has(job.agentId) || !this.isEnabled(job.agentId) || Date.now() < job.resetAt + GRACE_MS || this.processing.has(job.agentId)) continue;
      this.processing.add(job.agentId);
      pending.push(this.fire(job).finally(() => this.processing.delete(job.agentId)));
    }
    await Promise.all(pending);
  }
  private async fire(job: Job) {
    const generation = this.generation(job.agentId);
    const current = () => !this.stopped && this.jobs.get(job.agentId) === job &&
      !this.runningTurns.has(job.agentId) && this.generation(job.agentId) === generation && this.isEnabled(job.agentId);
    try {
      const snap = JSON.parse(await cli(["inspect", job.agentId, "--json"])) as Snapshot;
      if (!current()) return;
      if (snap.Id !== job.agentId || snap.Archived || !["idle", "error"].includes(snap.Status) || snap.UpdatedAt !== job.updatedAt || snap.PendingPermissions?.length) {
        this.cancel(job.agentId);
        console.info("会话状态已改变，未自动继续：", job.agentId);
        return;
      }
      const canResume = await this.canResume(job.agentId);
      if (!current()) return;
      if (!canResume) {
        this.cancel(job.agentId);
        console.info("会话已迁移、待审或已归档，未自动继续：", job.agentId);
        return;
      }
      // 任务可能来自旧版本或错误的识别。会话最后一条消息不是额度报错时，不发送继续消息。
      const last = await lastLoggedMessage(job.agentId);
      if (!current()) return;
      if (!isQuotaError(last)) {
        this.cancel(job.agentId);
        console.info("会话最后一条消息不是额度报错，未自动继续：", job.agentId);
        return;
      }
      job.phase = "sending";
      this.save();
      await cli(["send", job.agentId, PROMPT, "--no-wait", "--json"]);
      console.info("已发送继续消息：", job.agentId);
    } catch (error) {
      if (job.phase === "sending") console.error("发送结果未知，已停止自动重试：", job.agentId, String(error));
      else { console.warn("暂时无法检查会话，将稍后重试：", job.agentId, String(error)); return; }
    }
    if (this.jobs.get(job.agentId) === job) { this.jobs.delete(job.agentId); this.save(); this.clearDetection(job.agentId); }
  }
}
