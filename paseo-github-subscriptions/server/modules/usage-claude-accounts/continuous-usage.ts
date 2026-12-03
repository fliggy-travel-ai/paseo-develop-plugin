import { CrossUserUsage } from "./cross-user.ts";
import { ActiveSessions } from "./active-sessions.ts";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { UsageAccount, UsageReport, UsageScope } from "@getpaseo/plugin/server/usage";
import type { UsageInput } from "../../vendor/paseo-0.19.0/claude-usage-source/shared/input.ts";
import { isLocalUsageInput, type CombinedUsageInput } from "../../../shared/continuity-input.ts";
import { UsageContinuity, digest, readIdentity, type CredentialState } from "./continuity.ts";
import { discover, fetchUsage, resolveClaudeCredentials, claudeKeychainAccount } from "../../vendor/paseo-0.19.0/claude-usage-source/server/usage.ts";
import { paseoHome } from "./providers.ts";
import { QuotaRequests, quotaRequestMessage } from "./quota-requests.ts";
import { hasAuthOverride, initializeLogin, RenewalService, type RenewalTarget } from "./renewal.ts";
import type { MembershipStore } from "./membership.ts";

/** Keep vendor requests comfortably below the host's 20-second usage deadline. */
const boundedFetch: typeof fetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(8000) });

// 面板、容量计算与新建会话检查在同一进程内共用请求、缓存和等待。
const queryClients = new Map<string, { crossUser: CrossUserUsage; requests: QuotaRequests }>();
function sharedQueries(directory: string, home: string) {
  const key = resolve(directory);
  let clients = queryClients.get(key);
  if (!clients) {
    clients = {
      crossUser: new CrossUserUsage({ directory: key }),
      requests: new QuotaRequests(join(key, "request-cooldowns.json"), boundedFetch, Date.now,
        join(home, "claude-quota-resume", "request-cooldowns.json")),
    };
    queryClients.set(key, clients);
  }
  return clients;
}

export interface ContinuousUsageOptions {
  /** Paseo home (config.json, agents, projects). Default: PASEO_HOME or ~/.paseo. */
  home?: string;
  /** State directory (usage-history.json, cross-user-*.json, renewal/). Default: github-subscriptions/quota. */
  directory?: string;
  /** Start the background login renewal. Default true. */
  renewal?: boolean;
  membership?: MembershipStore;
}

export class ContinuousUsage {
  private activeSessions: ActiveSessions;
  private crossUser: CrossUserUsage;
  private requests: QuotaRequests;
  readonly history: UsageContinuity;
  private routes = new Map<string, NodeJS.ProcessEnv>();
  private renewal: RenewalService;
  private readonly home: string;
  private readonly renewalEnabled: boolean;
  private readonly membership?: MembershipStore;
  constructor(options: ContinuousUsageOptions = {}) {
    this.home = options.home ?? paseoHome(process.env);
    const directory = options.directory ?? join(this.home, "github-subscriptions", "quota");
    this.renewalEnabled = options.renewal ?? true;
    this.membership = options.membership;
    this.activeSessions = new ActiveSessions(this.home);
    ({ crossUser: this.crossUser, requests: this.requests } = sharedQueries(directory, this.home));
    this.history = new UsageContinuity(join(directory, "usage-history.json"));
    this.renewal = new RenewalService({
      targets: () => this.targets(),
      read: target => this.targetState(target),
      run: (target, before, signal) => initializeLogin({ target, before, signal,
        cwd: join(directory, "renewal"), read: () => this.targetState(target) }),
      // 正常查询会重新读取凭据；续期不触发全局额度请求。
      onRenewed: async () => {},
    });
  }
  start() { if (this.renewalEnabled) this.renewal.start(); }
  stop() { return this.renewal.stop(); }
  private inputs(env: NodeJS.ProcessEnv): UsageInput[] {
    const home = env.HOME || homedir();
    const dir = env.CLAUDE_CONFIG_DIR;
    const keychainDir = env.CLAUDE_SECURESTORAGE_CONFIG_DIR ?? dir;
    return [
      { route: { store: "keychain", service: `Claude Code-credentials${keychainDir ? `-${digest(keychainDir.normalize("NFC")).slice(0, 8)}` : ""}`, account: claudeKeychainAccount(env.USER) } },
      { route: { store: "claude", path: join(dir || join(home, ".claude"), ".credentials.json") } },
    ];
  }
  private async read(input: UsageInput, env: NodeJS.ProcessEnv) {
    const record = await resolveClaudeCredentials(input, { env });
    if (!record) return { record: null, state: null };
    const identityPath = env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, ".claude.json") : join(env.HOME || homedir(), ".claude.json");
    const state: CredentialState = { fingerprint: digest(record.oauth.accessToken), expires: record.expires,
      refreshable: !!record.oauth.refreshToken, identity: readIdentity(identityPath) };
    return { record, state };
  }
  private async targetState(target: RenewalTarget): Promise<CredentialState | null> {
    for (const input of this.inputs(target.env)) {
      const { state } = await this.read(input, target.env);
      if (state) return state;
    }
    return null;
  }
  /** The login of this provider cannot be used: no credentials, or expired with nothing to renew from. */
  async needsLogin(env: NodeJS.ProcessEnv): Promise<boolean> {
    if (this.crossUser.handles(env.CLAUDE_CONFIG_DIR)) return false;
    const state = await this.targetState({ id: "", env });
    return !state || (state.expires !== undefined && state.expires <= Date.now() && !state.refreshable);
  }
  /** The account identity (email as Anthropic reports it) kept in the provider's .claude.json, if any. */
  identityEmail(env: NodeJS.ProcessEnv): string | null {
    return this.localIdentity(env)?.label ?? null;
  }
  private localIdentity(env: NodeJS.ProcessEnv) {
    return readIdentity(env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, ".claude.json") : join(env.HOME || homedir(), ".claude.json"));
  }
  /** 复用已确认的身份和本地账号资料。打开设置页时不查询额度。 */
  membershipEmail(env: NodeJS.ProcessEnv): string | undefined {
    const dir = env.CLAUDE_CONFIG_DIR;
    if (dir && this.crossUser.handles(dir)) return this.crossUser.knownAccount(dir)?.label;
    const local = this.localIdentity(env);
    for (const input of this.inputs(env)) {
      const known = this.history.verifiedIdentity(input);
      if (known?.label && (!local || known.key === local.key)) return known.label;
    }
    return local?.label;
  }
  private targets(): RenewalTarget[] {
    const config = JSON.parse(readFileSync(join(this.home, "config.json"), "utf8"));
    const providers = config.agents?.providers ?? {};
    const base = { ...process.env }; delete base.CLAUDE_CONFIG_DIR;
    const seen = new Set<string>();
    return Object.entries(providers).flatMap(([id, value]) => {
      const provider = value as { extends?: string; enabled?: boolean; env?: Record<string, string> };
      if (provider.enabled === false || (id !== "claude" && provider.extends !== "claude") || hasAuthOverride(provider.env ?? {})) return [];
      if (id !== "claude" && !provider.env?.CLAUDE_CONFIG_DIR) return [];
      const env = { ...base, ...provider.env };
      if (this.crossUser.handles(env.CLAUDE_CONFIG_DIR)) return [];
      const key = env.CLAUDE_CONFIG_DIR || "default";
      if (seen.has(key)) return [];
      seen.add(key); return [{ id, env }];
    });
  }
  /** 容量读已发现的跨系统用户账号，不主动启动远端额度查询。 */
  discoverForCapacity = async (scope: UsageScope): Promise<UsageAccount[]> => {
    const dir = scope.kind === 'session' ? scope.env.CLAUDE_CONFIG_DIR : undefined;
    if (!dir || !this.crossUser.handles(dir)) return this.discover(scope);
    const account = this.crossUser.knownAccount(dir);
    return account ? [{ ...account, harness: 'Claude', input: { route: { store: 'cross-user', configDir: dir }, accountKey: account.key } }] : [];
  };
  /** Used by both global quota discovery and provider-name discovery. */
  discover = async (scope: UsageScope): Promise<UsageAccount[]> => {
    const env = scope.kind === "session" ? scope.env : process.env;
    if (this.crossUser.handles(env.CLAUDE_CONFIG_DIR)) return this.crossUser.discover(env.CLAUDE_CONFIG_DIR!);
    const managed = scope.kind === "global" || scope.provider === "claude";
    if (!managed) return (await discover(scope, {}, boundedFetch)).map(a => ({ ...a, input: { ...(a.input as object), accountKey: a.key } }));
    const before = new Map<string, CredentialState | null>();
    for (const input of this.inputs(env)) {
      const id = JSON.stringify(input.route);
      this.routes.set(id, env); before.set(id, (await this.read(input, env)).state);
    }
    const identity = [...before.values()].find(state => state?.identity)?.identity?.key
      ?? env.CLAUDE_CONFIG_DIR ?? env.HOME ?? homedir();
    const accounts = await discover(scope, {}, this.requests.forAccount(identity, env.CLAUDE_CONFIG_DIR ?? env.HOME ?? homedir()));
    const result: UsageAccount[] = [];
    for (const account of accounts) {
      const input = account.input as UsageInput;
      let stable = account;
      if (input.route.store === "keychain" || input.route.store === "claude") {
        const id = JSON.stringify(input.route);
        stable = this.history.observe(account, before.get(id) ?? null, (await this.read(input, env)).state);
      }
      result.push({ ...stable, input: { ...input, accountKey: stable.key } });
    }
    return result;
  };
  fetch = async (input: CombinedUsageInput): Promise<UsageReport> => {
    if (!isLocalUsageInput(input)) {
      const report = await this.crossUser.fetch(input.route.configDir, input.accountKey);
      const account = this.crossUser.knownAccount(input.route.configDir);
      return this.withAccountDetails(report, { CLAUDE_CONFIG_DIR: input.route.configDir }, account?.key === input.accountKey ? account.label : undefined);
    }
    if (input.route.store !== "claude" && input.route.store !== "keychain") {
      // 路径哈希用于标识本地登录。上游的 accountKey 只接受已发现的 Claude 账号标识。
      const vendorInput = input.accountKey === digest(JSON.stringify(input.route)) ? { route: input.route } : input;
      return fetchUsage(vendorInput, boundedFetch);
    }
    const env = this.routes.get(JSON.stringify(input.route));
    if (!env) return { status: "error", error: "正在重新确认账号，请稍后刷新额度" };
    const before = await this.read(input, env);
    if (!before.state) return { status: "error", error: "未找到登录凭据，请在对应账号的 Claude Code 终端登录" };
    const fallback = env.CLAUDE_CONFIG_DIR ?? env.HOME ?? homedir();
    const identity = before.state.identity?.key ?? fallback;
    const requestProblem = (): UsageReport | null => {
      const problem = this.requests.problem(identity, fallback);
      return problem ? { status: "error", error: quotaRequestMessage(problem) } : null;
    };
    // Expired first-time logins without metadata can still show the upstream sign-in remedy.
    if (!this.history.matches(input, input.accountKey, before.state)) {
      const sameLogin = before.state.identity?.key === input.accountKey || input.accountKey === digest(JSON.stringify(input.route));
      if (sameLogin && before.state.expires !== undefined && before.state.expires <= Date.now()) {
        return this.history.restoreMessage(input.accountKey, { status: "unavailable", problem: { kind: "expired", expiresAt: new Date(before.state.expires).toISOString(), refreshedBy: "claude" } });
      }
      // 令牌未过期但已被吊销时，账号发现读不到个人资料，身份无法确认。实际查询一次：
      // 只采用“被拒绝/过期”这类不含额度数据的结果，不会把额度算到错误账号上。
      if (sameLogin) {
        // 资料接口的临时故障不能靠再查额度确认身份，也不能误报为凭据变化。
        const problem = requestProblem();
        if (problem) return this.history.restoreMessage(input.accountKey, problem);
        const probe = await fetchUsage({ route: input.route }, this.requests.forAccount(identity, fallback), {
          env, readKeychainCredentials: async () => before.record ? { claudeAiOauth: { ...before.record.oauth, expiresAt: before.record.expires } } : null,
        }).catch(() => null);
        if (probe?.status === "unavailable") return this.history.restoreMessage(input.accountKey, probe);
        const probeProblem = requestProblem();
        if (probeProblem) return this.history.restoreMessage(input.accountKey, probeProblem);
      }
      return { status: "error", error: "登录凭据已变化，正在重新确认账号；请刷新额度，旧会话请重新打开" };
    }
    let report: UsageReport;
    try {
      report = await fetchUsage(input, this.requests.forAccount(identity, fallback), {
        env, readKeychainCredentials: async () => before.record ? { claudeAiOauth: { ...before.record.oauth, expiresAt: before.record.expires } } : null,
      });
      if (report.status === "error" && report.retryAt) {
        const problem = this.requests.problem(identity, fallback);
        if (problem) report = { ...report, error: quotaRequestMessage(problem) };
      }
    } catch (error) {
      const limited = error instanceof Error && error.message.startsWith("Rate limited by Claude.");
      report = requestProblem() ?? { status: "error", error: limited ? "额度接口暂时限流，将按服务要求等待后自动重试" : "额度查询暂时失败，后台会自动重试" };
    }
    const after = await this.read(input, env);
    if (!after.state || before.state.fingerprint !== after.state.fingerprint || before.state.identity?.key !== after.state.identity?.key) {
      return { status: "error", error: "查询期间登录发生变化，结果已丢弃，请刷新额度" };
    }
    this.history.record(input, before.state, after.state, report);
    // Keep normal structured problems; after reload, display disk history as unavailable text.
    const account = this.history.matches(input, input.accountKey, after.state) ? this.history.verifiedIdentity(input) : undefined;
    const email = account?.label ?? (account?.key === after.state.identity?.key ? after.state.identity?.label : undefined);
    return this.withAccountDetails(this.history.restoreMessage(input.accountKey, report), env, email);
  };
  private async withAccountDetails(report: UsageReport, env: NodeJS.ProcessEnv, email?: string): Promise<UsageReport> {
    if (report.status !== 'available') return report;
    let value: string;
    try { value = String(await this.activeSessions.count(env)); } catch { value = '暂不可用'; }
    const renewal = email ? this.membership?.detail(email) : undefined;
    return { ...report, details: [{ id: 'active_sessions', label: '未关闭会话（不含空闲子会话）', value },
      ...(renewal ? [renewal] : []), ...(report.details || [])] };
  }
}
