export type EventName =
  | 'asked'
  | 'answered'
  | 'user_reply'
  | 'turn_end'
  | 'idle'
  | 'error'
  | 'bg_cmd_done'
  /** Antigravity 子会话在本轮外续跑并已静默（Paseo 不发回合事件，MCP 也不通知）。 */
  | 'background_resumed'
  | 'subagent_done'
  | 'new_project'
  | 'new_workspace'
  | 'capacity'
  | 'main_finalized'
  | 'main_migration_planned'
  | 'main_switch_queued'
  | 'main_switch_cancelled'
  | 'main_provider_switched'
  | 'main_migrated'
  | 'lb_exception'
  | 'host_compatibility'
  | 'test';
export type Actor = 'user' | 'assistant' | 'automation';
export interface AgentInfo {
  id: string;
  workspaceId?: string | null;
  title?: string | null;
  provider?: string;
  parentAgentId?: string | null;
  labels?: Record<string, string>;
}
export interface WorkspaceInfo {
  id: string;
  name: string;
  labels?: string[];
  path?: string;
}
const FOLLOWUP = /(?:合并|merge)[\s\S]*\bmaster\b|\bmaster\b[\s\S]*(?:合并|merge)|复盘|retrospect|post.?mortem/i;

/** 只匹配执行文本。提交说明等 heredoc 正文可能提到复盘，但不代表正在执行复盘。 */
function commandNeedsUser(command: string): boolean {
  const heredocs: Array<{ delimiter: string; stripTabs: boolean }> = [];
  for (const line of command.split('\n')) {
    const pending = heredocs[0];
    if (pending) {
      if ((pending.stripTabs ? line.replace(/^\t+/, '') : line) === pending.delimiter) heredocs.shift();
      continue;
    }
    if (FOLLOWUP.test(line)) return true;
    for (const match of line.matchAll(/(?<!<)<<(-?)(?!<)\s*(?:'([^']+)'|"([^"]+)"|\\?([\w-]+))/g)) {
      heredocs.push({ delimiter: (match[2] ?? match[3] ?? match[4])!, stripTabs: match[1] === '-' });
    }
  }
  return false;
}

export const COMMAND_OUTPUT_LIMIT = 512;
export function summarizeShellNotice(data: unknown) {
  const shell = data as { callId?: unknown; status?: unknown; commandFollowup?: boolean; detail?: { type?: unknown; command?: unknown; output?: unknown; exitCode?: unknown } } | null;
  if (typeof shell?.callId !== 'string' || shell.detail?.type !== 'shell') return null;
  const followup = typeof shell.detail.command === 'string' ? commandNeedsUser(shell.detail.command) : shell.commandFollowup === true;
  const output = followup && typeof shell.detail.output === 'string' ? shell.detail.output : '';
  return {
    callId: shell.callId,
    status: typeof shell.status === 'string' ? shell.status : null,
    commandFollowup: followup,
    detail: {
      type: 'shell',
      exitCode: typeof shell.detail.exitCode === 'number' ? shell.detail.exitCode : null,
      ...(output && { output: output.length > COMMAND_OUTPUT_LIMIT ? '…' + output.slice(-(COMMAND_OUTPUT_LIMIT - 1)) : output }),
    },
  };
}

export function needsUser(data: unknown): boolean {
  const shell = summarizeShellNotice(data);
  return shell ? shell.commandFollowup : FOLLOWUP.test(JSON.stringify(data) || '');
}
export function questionSummary(data: unknown): {
  text: string;
  questions: unknown[];
  options: unknown[];
  recommended: unknown[];
} {
  const d = data as Record<string, unknown> | null;
  const input = d?.input as Record<string, unknown> | undefined;
  const questions = Array.isArray(input?.questions) ? input.questions : [];
  const firstQuestion = questions[0] as { question?: unknown } | undefined;
  const firstText = typeof firstQuestion?.question === 'string' ? firstQuestion.question.trim() : '';
  return {
    text: firstText || String(d?.title || d?.description || d?.name || ''),
    questions,
    options: Array.isArray(input?.questions)
      ? input.questions.flatMap((q: any) => (Array.isArray(q.options) ? q.options : []))
      : Array.isArray(d?.actions) ? d.actions : [],
    recommended: Array.isArray(input?.questions)
      ? input.questions.flatMap((q: any) => (q.options || []).filter((o: any) => o.recommended === true || o.isRecommended === true || /推荐|recommended/i.test(String(o.label || ''))))
      : [],
  };
}
export function wakePolicy(event: EventName): 'immediate' | 'coalesce' | 'none' {
  if (event === 'asked' || event === 'new_project' || event === 'new_workspace') return 'immediate';
  if (event === 'answered' || event === 'test') return 'none';
  return 'coalesce';
}
export function duplicateWorkspaceIds(workspaces: Map<string, WorkspaceInfo>, id: string, path: string): string[] {
  return [...workspaces.values()].filter(w => w.id !== id && w.path === path).map(w => w.id);
}
