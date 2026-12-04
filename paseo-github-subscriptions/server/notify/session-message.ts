import { buildAskedExtra } from '../modules/answer-escalation/webhook.ts';
import type { EscalationPrompt, QuestionAudience } from '../questions.ts';
import type { Notice } from './engine.ts';
import { summarizeShellNotice, type EventName } from './protocol.ts';

const EVENT_NAMES: Record<EventName, string> = {
  asked: '提问', answered: '已答复', user_reply: '用户回复', turn_end: '本轮结束', idle: '空闲', error: '错误',
  bg_cmd_done: '命令执行结束', background_resumed: '后台续跑结束', subagent_done: '子会话结束',
  new_project: '新项目', new_workspace: '新工作区', test: '测试', main_finalized: '主会话收尾',
  main_switch_queued: '主会话切换已排队', main_switch_cancelled: '主会话切换已撤回', main_provider_switched: '主会话原地切换完成',
  main_migration_planned: '主会话换号计划', main_migrated: '主会话换号', lb_exception: '换号异常', capacity: '容量',
  host_compatibility: '宿主 Paseo 兼容性告警',
};

function inline(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function clipped(value: unknown, max: number): string {
  const line = inline(value);
  if (line.length <= max) return line;
  const url = /https?:\/\/[^\s<>，。；！？）】「」]+/g;
  const plain = line.replace(url, '').trimEnd();
  return [plain.length > max ? `${plain.slice(0, max)}…` : plain, ...Array.from(line.matchAll(url), match => match[0])].filter(Boolean).join(' ');
}

function fields(values: Record<string, unknown>): string {
  return Object.entries(values).flatMap(([key, value]) => {
    if (typeof value === 'boolean') return [`${key}=${value}`];
    if (typeof value !== 'string' || !value.trim()) return [];
    // 一行一个字段，按首个等号分隔。转义百分号与会破坏行边界的字符。
    return [`${key}=${value.replace(/[%\s\u0000-\u001f\u007f]/g, encodeURIComponent)}`];
  }).join('\n');
}

function promptLine(prompt: EscalationPrompt): string {
  const options = prompt.options.map(option => {
    const label = inline(option.label);
    const recommended = option.recommended && !/推荐|recommended/i.test(label) ? '推荐' : '';
    const detail = [recommended, inline(option.description)].filter(Boolean).join('，');
    return `${label}${detail ? `（${detail}）` : ''}`;
  });
  const constraints = [prompt.multiSelect ? '可多选' : '', prompt.allowOther ? '可填其他' : ''].filter(Boolean).join('、');
  return [inline(prompt.question), options.length ? `选项${constraints ? `（${constraints}）` : ''}：${options.join(' / ')}` : ''].filter(Boolean).join('；');
}

interface MessageOptions {
  heading: '升级通知' | '会话事件通知';
  needOf?: (id: string) => string | null;
  sourceServerId?: string | null;
  questionExtra?: (notice: Notice) => Record<string, unknown>;
}

function memberMessage(notice: Notice, options: MessageOptions): string {
  const data = (notice.data && typeof notice.data === 'object' ? notice.data : {}) as Record<string, unknown>;
  const extra = { ...(notice.event === 'asked' ? (options.questionExtra ?? buildAskedExtra)(notice) : {}), ...notice.extra };
  const need = inline(extra.needId ?? data.needId ?? data.issue) || (notice.agentId ? inline(options.needOf?.(notice.agentId)) : '');
  const title = inline(notice.title || extra.workspaceTitle || data.title || data.projectDisplayName);
  const subject = [title ? `「${title}」` : !need && (notice.agentId || data.agentId || data.oldAgentId) ? '会话' : '', need ? `需求 ${/^\d+$/.test(need) ? '#' : ''}${need}` : ''].filter(Boolean).join(' · ');
  const source = [EVENT_NAMES[notice.event] ?? notice.event, subject, inline(notice.event === 'host_compatibility' ? data.machine : notice.machine)].filter(Boolean).join(' · ');
  const ref = { agentId: notice.agentId || data.agentId, serverId: extra.serverId ?? options.sourceServerId };
  const correlation = options.heading === '升级通知' ? (extra.correlationKey ?? notice.key) : undefined;
  let instruction: string;
  let metadata: Record<string, unknown> = {};
  switch (notice.event) {
    case 'asked': {
      const prompts = Array.isArray(extra.prompts) ? extra.prompts as EscalationPrompt[] : [];
      const audience = extra.audience as QuestionAudience | undefined;
      const answerVia = extra.answerVia;
      const action = audience?.ownerOnly
        ? '请提醒用户本人回答'
        : answerVia === 'browser-only' || answerVia === 'cloud-session'
          ? '请提醒用户到原页面回答'
          : '请核对原会话是否仍待答，再按授权处理';
      const questions = prompts.length ? prompts.map(promptLine).join('；') : inline(notice.questionSummary?.text);
      const reason = inline(audience?.reason).replace(/，请(?:用户本人|人工)确认$/, '');
      instruction = [questions, reason ? `${action}（${reason}）` : action].filter(Boolean).join(' · ');
      metadata = { ...ref, requestId: ref.agentId ? (extra.requestId ?? notice.requestId ?? notice.permissionId) : undefined, answerVia, ownerOnly: audience?.ownerOnly, correlationKey: correlation };
      for (const [i, prompt] of prompts.entries()) {
        if (prompt.answerKey && prompt.answerKey !== prompt.question) metadata[prompts.length === 1 ? 'answerKey' : `answerKey.${i + 1}`] = prompt.answerKey;
      }
      break;
    }
    case 'error': {
      const shell = summarizeShellNotice(data);
      const outcome = data.outcome as { error?: { message?: unknown } } | undefined;
      const status = inline(data.status);
      const previous = inline(data.previous);
      const detail = shell ? `命令退出码 ${shell.detail.exitCode ?? '未知'}${shell.detail.output ? `，${clipped(shell.detail.output, 160)}` : ''}`
        : clipped(outcome?.error?.message ?? data.message, 160) || (status ? `会话状态 ${previous ? `${previous} → ` : ''}${status}` : '');
      instruction = [detail, '请核对原会话并处理'].filter(Boolean).join(' · ');
      metadata = { ...ref, correlationKey: correlation };
      break;
    }
    case 'main_finalized':
      instruction = data.ok === false ? `${clipped(data.reason, 100) || '收尾失败'}，请检查后续步骤` : '收尾完成，请更新巡检名单和工单';
      metadata = { ...ref, correlationKey: correlation };
      break;
    case 'host_compatibility':
      instruction = `宿主 ${inline(data.previousVersion)} → ${inline(data.hostVersion)}，插件 SDK ${inline(data.sdkVersion)} · ${data.protocolFailure ? '发现协议校验失败 · ' : ''}请核对本机额度、跨主机额度和会话事件的协议兼容性`;
      break;
    case 'main_switch_queued':
    case 'main_switch_cancelled':
    case 'main_provider_switched':
    case 'main_migration_planned':
    case 'main_migrated':
    case 'lb_exception': {
      const providers = [inline(data.fromProvider), inline(data.toProvider)].filter(Boolean).join(' → ');
      const cancelled: Record<string, string> = {
        recovered: '原账号额度已恢复', manual: '用户改为手动换号', disabled: '自动换号已停用', user_withdrew: '排队请求已撤销',
      };
      const action = notice.event === 'main_switch_queued' ? (data.waitingForAnswer === true ? '等提问答复后生效' : '等守护进程执行')
        : notice.event === 'main_switch_cancelled' ? (cancelled[inline(data.reason)] ?? '请核对原会话')
          : notice.event === 'main_provider_switched' ? '请按同一会话读回并核对需求单'
            : notice.event === 'main_migrated' ? (data.fallbackReason ? '回退到新建会话并接任，请更新巡检名单和工单'
              : data.method === 'new_session' ? '新建会话接任，请更新巡检名单和工单' : '请更新巡检名单和工单')
              : notice.event === 'main_migration_planned' || data.shadow === true ? '请记录本次试算'
          : data.reason === 'manual' ? '请核对额度并请示用户'
            : data.reason === 'recovery_failed' ? '请检查插件日志'
              : data.fallbackUnavailable === true ? '切换未生效，当前无法安全新建接任' : '请读回迁移状态与审计，再按异常原因处理';
      instruction = [providers, action].filter(Boolean).join(' · ');
      metadata = { oldAgentId: data.oldAgentId, newAgentId: data.newAgentId, reason: data.reason, method: data.method, fallbackReason: data.fallbackReason, switchMessageId: data.switchMessageId, shadow: data.shadow === true ? true : undefined, correlationKey: correlation };
      break;
    }
    case 'new_project':
      instruction = '请核对项目名称';
      break;
    case 'new_workspace': {
      const duplicates = Array.isArray(data.duplicateWorkspaceIds) ? data.duplicateWorkspaceIds.length : 0;
      instruction = `${duplicates ? `有 ${duplicates} 个同路径工作区，请核对重复项及` : '请核对'}命名和阶段`;
      if (duplicates) metadata.workspaceId = data.workspaceId ?? notice.workspaceId;
      break;
    }
    case 'background_resumed': {
      const active = typeof data.runningTools === 'number' && data.runningTools > 0 ? `仍有 ${data.runningTools} 个工具在运行` : '';
      instruction = [active, clipped(data.lastAssistant, 120), '请查看子会话结果并继续处理'].filter(Boolean).join(' · ');
      metadata = ref;
      break;
    }
    case 'test':
      instruction = '送达测试，无需处理';
      break;
    default:
      instruction = '请核对当前状态并继续处理';
      metadata = ref;
  }
  const url = inline(extra.url ?? data.url);
  const link = /^https?:\/\/\S+$/.test(url) && !instruction.includes(url) ? url : '';
  return [`${source} · ${instruction}${link ? ` · ${link}` : ''}`, fields(metadata)].filter(Boolean).join('\n');
}

/** 每个事件一行，后续只附处理所需字段。合并消息保留各事件的字段边界。 */
export function sessionMessage(notice: Notice, options: MessageOptions): string {
  const rows = notice.events?.length ? notice.events : [notice];
  const heading = `【${options.heading}】`;
  return rows.length === 1 ? heading + memberMessage(rows[0]!, options)
    : `${heading}合并 ${rows.length} 条\n\n${rows.map(row => memberMessage(row, options)).join('\n\n')}`;
}
