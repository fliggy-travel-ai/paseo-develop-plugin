/**
 * 工单依赖图：成环检测、引用检查和分层布局。纯函数，只依赖输入。
 *
 * 规则（同看板第 4.4 节）：
 * - 只有 `dependsOn` 参与分层，等待边不参与。
 * - 没有依赖、也不被任何工单依赖的工单不进分层，归入网格 `free`。
 * - 层号是从根到该工单的最长路径长度；层内顺序按上游平均位置排，减少交叉，相同时按登记顺序。
 * - 被 2 个以上工单等待的工单标金色。
 */

export interface GraphTicket {
  key: string;
  dependsOn: readonly string[];
  /** 登记顺序。 */
  order: number;
}

export type DependencyProblem =
  | { kind: 'unknown'; ticket: string; missing: string }
  | { kind: 'self'; ticket: string }
  | { kind: 'cycle'; cycle: string[] };

/** 检查依赖：引用不存在的键、依赖自己、成环。没有问题时返回空数组。环按“依赖”方向列出（前一项依赖后一项），首尾相同。 */
export function checkDependencies(tickets: readonly GraphTicket[]): DependencyProblem[] {
  const problems: DependencyProblem[] = [];
  const keys = new Set(tickets.map(ticket => ticket.key));
  const byKey = new Map(tickets.map(ticket => [ticket.key, ticket]));
  for (const ticket of tickets) {
    for (const dep of ticket.dependsOn) {
      if (dep === ticket.key) problems.push({ kind: 'self', ticket: ticket.key });
      else if (!keys.has(dep)) problems.push({ kind: 'unknown', ticket: ticket.key, missing: dep });
    }
  }
  const cycle = findCycle(tickets, byKey);
  if (cycle) problems.push({ kind: 'cycle', cycle });
  return problems;
}

function findCycle(tickets: readonly GraphTicket[], byKey: Map<string, GraphTicket>): string[] | null {
  const state = new Map<string, 'visiting' | 'done'>();
  const stack: string[] = [];
  const sorted = [...tickets].sort((a, b) => a.order - b.order);
  const visit = (key: string): string[] | null => {
    state.set(key, 'visiting');
    stack.push(key);
    for (const dep of byKey.get(key)?.dependsOn ?? []) {
      if (dep === key || !byKey.has(dep)) continue;
      const seen = state.get(dep);
      if (seen === 'visiting') return [...stack.slice(stack.indexOf(dep)), dep];
      if (!seen) {
        const found = visit(dep);
        if (found) return found;
      }
    }
    stack.pop();
    state.set(key, 'done');
    return null;
  };
  for (const ticket of sorted) {
    if (state.has(ticket.key)) continue;
    const found = visit(ticket.key);
    if (found) return found;
  }
  return null;
}

/** 把检查结果写成给主会话看的错误句，用任务名称。 */
export function describeDependencyProblems(problems: readonly DependencyProblem[], titleOf: (key: string) => string): string {
  return problems.map(problem => {
    if (problem.kind === 'unknown') return `「${titleOf(problem.ticket)}」依赖不存在的工单键 ${problem.missing}`;
    if (problem.kind === 'self') return `「${titleOf(problem.ticket)}」依赖了自己`;
    return `依赖成环（箭头表示依赖）：${problem.cycle.map(key => `「${titleOf(key)}」`).join(' → ')}`;
  }).join('；');
}

export interface LayoutResult {
  /** 每层的工单键，按层内顺序。 */
  layers: string[][];
  /** 工单键 → 层号；网格中的工单没有条目。 */
  layerOf: Map<string, number>;
  /** 工单键 → 层内顺序。 */
  positionOf: Map<string, number>;
  /** 没有依赖关系的工单，按登记顺序；调用方再按状态排序。 */
  free: string[];
  edges: { from: string; to: string }[];
}

/**
 * 分层布局。输入应已通过 `checkDependencies`；仍有环或未知引用时，相关的边被忽略，不抛错。
 */
export function layoutDependencies(tickets: readonly GraphTicket[]): LayoutResult {
  const sorted = [...tickets].sort((a, b) => a.order - b.order);
  const keys = new Set(sorted.map(ticket => ticket.key));
  const deps = new Map<string, string[]>();
  const dependents = new Map<string, string[]>();
  for (const ticket of sorted) {
    const valid = [...new Set(ticket.dependsOn)].filter(dep => dep !== ticket.key && keys.has(dep));
    deps.set(ticket.key, valid);
    for (const dep of valid) dependents.set(dep, [...(dependents.get(dep) ?? []), ticket.key]);
  }

  const free = sorted.filter(ticket => (deps.get(ticket.key)?.length ?? 0) === 0 && !dependents.has(ticket.key)).map(ticket => ticket.key);
  const freeSet = new Set(free);
  const graphKeys = sorted.map(ticket => ticket.key).filter(key => !freeSet.has(key));

  // 最长路径分层；遇到环时停在当前深度，避免死循环。
  const layerOf = new Map<string, number>();
  const visiting = new Set<string>();
  const depth = (key: string): number => {
    const known = layerOf.get(key);
    if (known !== undefined) return known;
    if (visiting.has(key)) return 0;
    visiting.add(key);
    let level = 0;
    for (const dep of deps.get(key) ?? []) level = Math.max(level, depth(dep) + 1);
    visiting.delete(key);
    layerOf.set(key, level);
    return level;
  };
  for (const key of graphKeys) depth(key);

  const layerCount = graphKeys.length ? Math.max(...graphKeys.map(key => layerOf.get(key)!)) + 1 : 0;
  const layers: string[][] = Array.from({ length: layerCount }, () => []);
  for (const key of graphKeys) layers[layerOf.get(key)!]!.push(key);

  const orderOf = new Map(sorted.map(ticket => [ticket.key, ticket.order]));
  const positionOf = new Map<string, number>();
  layers.forEach((layer, index) => {
    if (index > 0) {
      const center = (key: string) => {
        const ups = (deps.get(key) ?? []).filter(dep => positionOf.has(dep));
        return ups.length ? ups.reduce((sum, dep) => sum + positionOf.get(dep)!, 0) / ups.length : Number.POSITIVE_INFINITY;
      };
      layer.sort((a, b) => center(a) - center(b) || orderOf.get(a)! - orderOf.get(b)!);
    }
    layer.forEach((key, position) => positionOf.set(key, position));
  });

  const edges = graphKeys.flatMap(key => (deps.get(key) ?? []).map(dep => ({ from: dep, to: key })));
  return { layers, layerOf, positionOf, free, edges };
}

/** 被等待的统计：返回工单键 → 等它的工单列表。`waitingOn` 只计入状态为等待的工单。 */
export function waitedByMap(waiting: readonly { key: string; waitingOn: readonly string[] }[], keys: ReadonlySet<string>): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const ticket of waiting) {
    for (const target of new Set(ticket.waitingOn)) {
      if (target === ticket.key || !keys.has(target)) continue;
      result.set(target, [...(result.get(target) ?? []), ticket.key]);
    }
  }
  return result;
}

/** 被 2 个以上工单等待时标金色。 */
export const GOLD_WAITERS = 2;
