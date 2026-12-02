import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  balanceToneFromRemaining,
  toneFromUsedPct,
  unavailable,
  windowFromUsedPct,
  type UsageAccount,
  type UsageBalance,
  type UsageDetail,
  type UsageReport,
  type UsageScope,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";

export interface MagpieProviderConfigEntry {
  enabled?: boolean;
  label?: string;
  extends?: string;
  command?: string[] | string;
  env?: Record<string, string>;
}

export const MagpieAccountInputSchema = z.object({
  providerId: z.string(),
  label: z.string().optional(),
  kind: z.string(),
  quotaUrl: z.string(),
});
export type MagpieAccountInput = z.infer<typeof MagpieAccountInputSchema>;

const QuotaResponseSchema = z.object({
  data: z.array(z.unknown()),
});

const QuotaRowSchema = z.object({
  provider: z.string(),
  name: z.string().optional(),
  kind: z.string().optional(),
  user: z.string().optional(),
  windows: z.array(z.unknown()).optional(),
  balance: z.string().nullish(),
  readAt: z.string().optional(),
  lastServedAt: z.string().optional(),
  last: z.boolean().optional(),
});

type QuotaRow = z.infer<typeof QuotaRowSchema>;

const QuotaWindowSchema = z.object({
  name: z.string().optional(),
  used: z.union([z.number(), z.string()]).nullish(),
  remaining: z.union([z.number(), z.string()]).nullish(),
  resetsAt: z.string().nullish(),
  text: z.boolean().optional(),
});

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

const UPSTREAM_PROVIDERS_BY_KIND: Readonly<Record<string, ReadonlySet<string>>> = {
  claude: new Set(["anthropic", "claude"]),
  codex: new Set(["codex", "openai"]),
  antigravity: new Set(["agy-cli", "antigravity"]),
  grok: new Set(["grok"]),
  cursor: new Set(["cursor"]),
  deepseek: new Set(["deepseek"]),
};

const HARNESS_LABEL_BY_KIND: Readonly<Record<string, string>> = {
  claude: "Claude",
  codex: "Codex",
  antigravity: "Antigravity",
  grok: "Grok",
  cursor: "Cursor",
  opencode: "OpenCode",
  pi: "Pi",
};

function commandArray(cmd: string[] | string | undefined): string[] {
  if (Array.isArray(cmd)) return cmd.filter((part): part is string => typeof part === "string");
  if (typeof cmd === "string" && cmd.trim()) return [cmd.trim()];
  return [];
}

function readJson(filePath: string): Record<string, any> | undefined {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, any>)
      : undefined;
  } catch {
    return undefined;
  }
}

function codexBaseUrl(directory: string): string | undefined {
  let text: string;
  try {
    text = readFileSync(path.join(directory, "config.toml"), "utf8");
  } catch {
    return undefined;
  }
  const [root, ...sections] = text.split(/^\s*(?=\[)/m);
  const value = (source: string, key: string) =>
    source.match(new RegExp(`^\\s*${key}\\s*=\\s*["']([^"']+)["']`, "m"))?.[1];
  const provider = value(root ?? "", "model_provider");
  const selected =
    provider &&
    sections.find((section) => section.split("\n", 1)[0]?.trim() === `[model_providers.${provider}]`);
  return (selected ? value(selected, "base_url") : undefined) ?? value(root ?? "", "openai_base_url");
}

function normalizeKindFromPrefix(id: string): string {
  if (id.startsWith("claude-")) return "claude";
  if (id.startsWith("codex-")) return "codex";
  if (id.startsWith("grok-")) return "grok";
  if (id.startsWith("opencode-")) return "opencode";
  if (id.startsWith("glm-")) return "glm";
  return id;
}

/**
 * 仅允许本机回环地址的 HTTP/HTTPS 端点并拼接 `/v1/magpie/quotas`。
 */
export function localMagpieQuotaUrl(base: string | undefined): string | undefined {
  if (!base) return undefined;
  try {
    const url = new URL(base);
    if (!["http:", "https:"].includes(url.protocol) || !LOOPBACK_HOSTS.has(url.hostname)) {
      return undefined;
    }
    const cleanPath = url.pathname
      .replace(/\/(?:v1|backend-api)(?:\/.*)?$/u, "")
      .replace(/\/+$/u, "");
    return `${url.origin}${cleanPath}/v1/magpie/quotas`;
  } catch {
    return undefined;
  }
}

/**
 * 沿 `extends` 链解析 Provider 的类型、标签和合并后的环境配置（不混入当前进程全局环境变量）。
 */
export function resolveProviderRoute(
  providerId: string,
  providers: Record<string, MagpieProviderConfigEntry>,
): { kind: string; env: Record<string, string>; label?: string } {
  const chain = new Set<string>();
  const entries: MagpieProviderConfigEntry[] = [];
  let current: string | undefined = providerId;
  while (current && !chain.has(current)) {
    chain.add(current);
    const entry: MagpieProviderConfigEntry = providers[current] ?? {};
    entries.unshift(entry);
    current = entry.extends;
  }

  const command = commandArray(entries.findLast((entry) => entry.command)?.command);
  const rootName = [...chain].at(-1) ?? providerId;
  let kind = normalizeKindFromPrefix(rootName);

  if (command.some((part) => /(?:^|\/)claude(?:-[^/]+)?$/u.test(part))) kind = "claude";
  if (command.some((part) => /(?:^|\/)codex(?:-[^/]+)?$/u.test(part))) kind = "codex";
  if (command.some((part) => /(?:^|\/)cursor-agent(?:-[^/]+)?$/u.test(part))) kind = "cursor";
  if (command.some((part) => /(?:^|\/)agy(?:-paseo(?:-[^/]+)?)?$/u.test(part))) kind = "antigravity";
  if (command.some((part) => /(?:^|\/)pi$/u.test(part))) kind = "pi";
  if (command.some((part) => /(?:^|\/)(?:@qoder-ai\/qodercli|qodercli)(?:@[^/]*)?$/u.test(part))) kind = "qoder";
  if (command.some((part) => /^glm-acp-agent(?:@|$)/u.test(part)) || providerId === "glm-acp-agent" || providerId.startsWith("glm-")) {
    kind = "glm";
  }
  if (command.some((part) => /(?:^|\/)grok$/u.test(part)) || providerId === "grok" || providerId.startsWith("grok-")) {
    kind = "grok";
  }
  if (command.some((part) => /(?:^|\/)opencode$/u.test(part)) || providerId === "opencode" || providerId.startsWith("opencode-")) {
    kind = "opencode";
  }

  const env: Record<string, string> = {};
  for (const entry of entries) {
    if (entry.env) Object.assign(env, entry.env);
  }
  const label = entries.findLast((entry) => typeof entry.label === "string" && entry.label.trim())?.label?.trim();
  return { kind, env, label };
}

/**
 * 按 Provider 环境与 CLI 配置文件解析本机 Magpie `/v1/magpie/quotas` 地址。
 */
export function resolveMagpieQuotaUrl(
  kind: string,
  env: Record<string, string | undefined>,
  home: string,
): string | undefined {
  const explicit = env.ANTHROPIC_BASE_URL || env.OPENAI_BASE_URL || env.MAGPIE_URL;
  if (explicit) return localMagpieQuotaUrl(explicit);

  const resolveHome = (target: string) => target.replace(/^~(?=$|\/)/u, home);
  const userHome = resolveHome(env.HOME || home);

  if (kind === "claude") {
    const configDir = resolveHome(env.CLAUDE_CONFIG_DIR || path.join(userHome, ".claude"));
    const settings = readJson(path.join(configDir, "settings.json"));
    const base = typeof settings?.env?.ANTHROPIC_BASE_URL === "string" ? settings.env.ANTHROPIC_BASE_URL : undefined;
    return localMagpieQuotaUrl(base);
  }
  if (kind === "codex") {
    const codexDir = resolveHome(env.CODEX_HOME || path.join(userHome, ".codex"));
    return localMagpieQuotaUrl(codexBaseUrl(codexDir));
  }
  if (kind === "pi") {
    const piDir = resolveHome(env.PI_CODING_AGENT_DIR || path.join(userHome, ".pi", "agent"));
    const settings = readJson(path.join(piDir, "settings.json"));
    const parsedProviders = z
      .record(z.string(), z.object({ baseUrl: z.string().optional() }))
      .safeParse(readJson(path.join(piDir, "models.json"))?.providers);
    if (parsedProviders.success) {
      const defaultName = typeof settings?.defaultProvider === "string" ? settings.defaultProvider : undefined;
      const selected =
        (defaultName ? parsedProviders.data[defaultName] : undefined) ??
        Object.values(parsedProviders.data).find((provider) => provider.baseUrl);
      return localMagpieQuotaUrl(selected?.baseUrl);
    }
  }
  return undefined;
}

export function upstreamProvidersForKind(kind: string): ReadonlySet<string> | null {
  return UPSTREAM_PROVIDERS_BY_KIND[kind] ?? null;
}

/**
 * 解析 Magpie 返回的余额字符串（如 `≈$100.00`、`120 credits`）。
 */
export function parseMagpieBalance(
  raw: string | null | undefined,
): { amount: number; unit: UsageBalance["unit"] } | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  const usdMatch = trimmed.match(/^(?:≈|~|approx\.?)?\s*(?:US)?\$\s*(-?\d+(?:,\d{3})*(?:\.\d+)?)$/iu)
    ?? trimmed.match(/^(-)\s*(?:US)?\$\s*(\d+(?:,\d{3})*(?:\.\d+)?)$/iu);
  if (usdMatch) {
    const numText = usdMatch.length === 3 ? `-${usdMatch[2]}` : usdMatch[1]!;
    const amount = Number(numText.replaceAll(",", ""));
    if (Number.isFinite(amount)) {
      return { amount: Math.round(amount * 100) / 100, unit: "usd" };
    }
  }

  const unitMatch = trimmed.match(/^(?:≈|~)?\s*(-?\d+(?:,\d{3})*(?:\.\d+)?)\s*(usd|credits?|requests?|tokens?)$/iu);
  if (!unitMatch) return null;
  const amount = Number(unitMatch[1]!.replaceAll(",", ""));
  if (!Number.isFinite(amount)) return null;

  const rawUnit = unitMatch[2]!.toLowerCase();
  const unit: UsageBalance["unit"] =
    rawUnit === "usd"
      ? "usd"
      : rawUnit.startsWith("credit")
        ? "credits"
        : rawUnit.startsWith("request")
          ? "requests"
          : "tokens";
  return {
    amount: unit === "usd" ? Math.round(amount * 100) / 100 : Math.round(amount * 1000) / 1000,
    unit,
  };
}

/**
 * 发现本机 Paseo 配置中指向本机 Magpie 且未停用的 Provider。
 */
export function discoverMagpieAccounts(
  scope: UsageScope,
  providers: Record<string, MagpieProviderConfigEntry>,
  home: string,
): UsageAccount[] {
  const candidates: Record<string, MagpieProviderConfigEntry> = Object.prototype.hasOwnProperty.call(providers, "claude")
    ? { ...providers }
    : { claude: {}, ...providers };

  const accounts: UsageAccount[] = [];
  for (const [providerId, cfg] of Object.entries(candidates)) {
    // 仅检查当前 Provider 自身是否停用；父级（如默认 claude）停用不影响启用中的派生 Provider（如 claude-magpie）。
    if (cfg?.enabled === false) continue;
    if (scope.kind === "session" && scope.provider !== providerId) continue;

    const route = resolveProviderRoute(providerId, candidates);
    const effectiveEnv: Record<string, string | undefined> =
      scope.kind === "session" ? { ...route.env, ...scope.env } : route.env;
    const quotaUrl = resolveMagpieQuotaUrl(route.kind, effectiveEnv, home);
    if (!quotaUrl) continue;

    const label = cfg?.label?.trim() || route.label?.trim() || providerId;
    accounts.push({
      key: providerId,
      label,
      harness: HARNESS_LABEL_BY_KIND[route.kind] ?? "Magpie",
      provider: providerId,
      input: {
        providerId,
        label,
        kind: route.kind,
        quotaUrl,
      } satisfies MagpieAccountInput,
    });
  }
  return accounts;
}

function numericPct(value: number | string | null | undefined): number | undefined {
  if (value == null || value === "") return undefined;
  const parsed = typeof value === "number" ? value : Number(value.trim().replace(/%$/u, ""));
  return Number.isFinite(parsed) ? parsed : undefined;
}

function roundPct(value: number): number {
  return Math.round(Math.max(0, Math.min(100, value)) * 10) / 10;
}

function buildRowBaseLabel(row: QuotaRow, index: number): string {
  const user = row.user?.trim();
  if (user) return user;
  const familyName = row.name?.trim() || row.provider;
  return `${familyName} #${index + 1}`;
}

/**
 * 向本机 Magpie `/v1/magpie/quotas` 查询对应上游池的实时余额或额度窗口。
 */
export async function fetchMagpieUsage(
  input: MagpieAccountInput,
  options?: { fetchImpl?: typeof fetch; timeoutMs?: number },
): Promise<UsageReport> {
  const quotaUrl = localMagpieQuotaUrl(input.quotaUrl);
  if (!quotaUrl) {
    return { status: "error", error: "Magpie 额度地址必须为本机回环地址" };
  }

  let response: Response;
  try {
    response = await (options?.fetchImpl ?? fetch)(quotaUrl, {
      signal: AbortSignal.timeout(options?.timeoutMs ?? 5000),
      redirect: "error",
      headers: { Accept: "application/json" },
    });
  } catch {
    return { status: "error", error: "无法连接 Magpie 额度接口，请检查本机 Magpie 网关是否运行" };
  }

  if (!response.ok) {
    return { status: "error", error: `Magpie 额度接口返回 HTTP ${response.status}` };
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return { status: "error", error: "Magpie 额度接口返回格式无效" };
  }

  const parsedTop = QuotaResponseSchema.safeParse(body);
  if (!parsedTop.success) {
    return { status: "error", error: "Magpie 额度接口返回格式无效" };
  }

  const allowedProviders = upstreamProvidersForKind(input.kind);
  const matched: QuotaRow[] = [];
  for (const rawRow of parsedTop.data.data) {
    const parsedRow = QuotaRowSchema.safeParse(rawRow);
    if (!parsedRow.success) continue;
    if (allowedProviders && !allowedProviders.has(parsedRow.data.provider)) continue;
    matched.push(parsedRow.data);
  }

  if (matched.length === 0) {
    return unavailable({ kind: "no_quota", detail: "Magpie 未返回对应上游的额度信息" });
  }

  const baseLabels = matched.map((row, index) => buildRowBaseLabel(row, index));
  const labelTotals = new Map<string, number>();
  for (const base of baseLabels) {
    labelTotals.set(base, (labelTotals.get(base) ?? 0) + 1);
  }
  const labelSeen = new Map<string, number>();

  const perKeyBalances: UsageBalance[] = [];
  const unparsedDetails: UsageDetail[] = [];
  const windows: UsageWindow[] = [];
  let usdCount = 0;
  let usdSum = 0;
  let latestObservedMs = Number.NaN;
  let lastServedUser: string | undefined;

  matched.forEach((row, index) => {
    const base = baseLabels[index]!;
    const occurrence = (labelSeen.get(base) ?? 0) + 1;
    labelSeen.set(base, occurrence);
    const uniqueBase = (labelTotals.get(base) ?? 0) > 1 ? `${base} #${occurrence}` : base;
    const displayLabel = row.last === true ? `${uniqueBase}（当前）` : uniqueBase;

    if (row.last === true && row.user?.trim()) {
      lastServedUser ??= row.user.trim();
    }

    const readMs = row.readAt ? Date.parse(row.readAt) : Number.NaN;
    if (Number.isFinite(readMs) && (!Number.isFinite(latestObservedMs) || readMs > latestObservedMs)) {
      latestObservedMs = readMs;
    }

    if (row.balance) {
      const parsedBalance = parseMagpieBalance(row.balance);
      if (parsedBalance) {
        if (parsedBalance.unit === "usd") {
          usdCount += 1;
          usdSum += parsedBalance.amount;
        }
        perKeyBalances.push({
          id: `account_${index + 1}`,
          label: displayLabel,
          remaining: parsedBalance.amount,
          unit: parsedBalance.unit,
          tone: balanceToneFromRemaining(parsedBalance.amount),
        });
      } else if (row.balance.trim()) {
        unparsedDetails.push({
          id: `balance_${index + 1}`,
          label: uniqueBase,
          value: row.balance.trim(),
        });
      }
    }

    (row.windows ?? []).forEach((rawWindow, windowIdx) => {
      const parsedWindow = QuotaWindowSchema.safeParse(rawWindow);
      if (!parsedWindow.success || parsedWindow.data.text === true) return;
      const winName = parsedWindow.data.name?.trim();
      if (winName?.toLowerCase() === "total") return;

      const usedRaw = numericPct(parsedWindow.data.used);
      const remainingRaw = numericPct(parsedWindow.data.remaining);
      const usedPct =
        usedRaw !== undefined
          ? roundPct(usedRaw)
          : remainingRaw !== undefined
            ? roundPct(100 - remainingRaw)
            : undefined;
      if (usedPct === undefined) return;

      const resetsMs = parsedWindow.data.resetsAt ? Date.parse(parsedWindow.data.resetsAt) : Number.NaN;
      const resetsAt = Number.isFinite(resetsMs) ? new Date(resetsMs).toISOString() : null;
      const labelText = winName || `Window ${windowIdx + 1}`;
      const prefixLabel = matched.length > 1 ? `${uniqueBase} · ${labelText}` : labelText;
      windows.push(
        windowFromUsedPct({
          id: `account_${index + 1}_${labelText.toLowerCase().replace(/[^a-z0-9]+/gu, "_")}`,
          label: prefixLabel,
          summary: false,
          utilizationPct: usedPct,
          resetsAt,
          tone: toneFromUsedPct(usedPct),
        }),
      );
    });
  });

  let finalWindows = windows;
  if (windows.length > 0) {
    let bestIdx = 0;
    let bestUsed = windows[0]!.usedPct ?? 0;
    for (let i = 1; i < windows.length; i += 1) {
      const candidateUsed = windows[i]!.usedPct ?? 0;
      if (matched.length > 1 ? candidateUsed < bestUsed : candidateUsed > bestUsed) {
        bestUsed = candidateUsed;
        bestIdx = i;
      }
    }
    finalWindows = windows.map((win, i) => ({
      ...win,
      summary: i === bestIdx,
    }));
  }

  const balances: UsageBalance[] =
    usdCount >= 2
      ? [
          {
            id: "pool_total",
            label: "池子总余额",
            remaining: Math.round(usdSum * 100) / 100,
            unit: "usd",
            tone: balanceToneFromRemaining(usdSum),
          },
          ...perKeyBalances,
        ]
      : perKeyBalances;

  const details: UsageDetail[] = [
    { id: "provider_id", label: "Provider ID", value: input.providerId },
    ...(lastServedUser ? [{ id: "last_served", label: "最近路由", value: lastServedUser }] : []),
    ...unparsedDetails,
  ];

  const allBalanceRows = matched.every((row) => row.kind === "balance") || (finalWindows.length === 0 && balances.length > 0);
  const planLabel = allBalanceRows ? `${matched.length} 个上游 Key` : `${matched.length} 个上游账号`;

  return {
    status: "available",
    planLabel,
    ...(Number.isFinite(latestObservedMs) ? { observedAt: new Date(latestObservedMs).toISOString() } : {}),
    windows: finalWindows,
    balances,
    details,
  };
}
