import {
  ODD_MAIN_STAGES,
  ODD_STAGES,
  type OddStage,
  type StageBar,
  type TaskOverviewNeedFile,
} from './task-overview.ts';

/**
 * 从工作区名解析 ODD 阶段。格式同 DSH `set_stage.py`：`<需求单号>【<阶段>】<需求名>`。
 * 返回 null 表示名称不是这个格式；`stage` 为 null 表示括号里不是 11 个阶段词之一。
 */
export interface ParsedWorkspaceTitle {
  need: string;
  /** 括号中的原文。 */
  rawStage: string;
  stage: OddStage | null;
  name: string;
}

const TITLE = /^\s*(\d+)【([^】]+)】(.+?)\s*$/;

export function parseWorkspaceTitle(title: string | null | undefined): ParsedWorkspaceTitle | null {
  if (!title) return null;
  const match = TITLE.exec(title);
  if (!match) return null;
  const rawStage = match[2]!.trim();
  const stage = (ODD_STAGES as readonly string[]).includes(rawStage) ? rawStage as OddStage : null;
  return { need: match[1]!, rawStage, stage, name: match[3]! };
}

/**
 * 生成阶段条。`lastStage` 是需求文件记下的上一个非“暂停”阶段，暂停时用它定位已完成的阶段。
 * “已完成”阶段本身也标为 done。
 */
export function buildStageBar(input: {
  title: string | null | undefined;
  need: string;
  lastStage: OddStage | null;
  rework: TaskOverviewNeedFile['rework'];
  repoStages: TaskOverviewNeedFile['repoStages'];
}): StageBar {
  const parsed = parseWorkspaceTitle(input.title);
  let problem: string | null = null;
  let current: OddStage | null = null;
  if (!parsed) problem = '工作区名不是“单号【阶段】需求名”格式';
  else if (parsed.need !== input.need) problem = `工作区名中的单号 ${parsed.need} 与需求 ${input.need} 不一致`;
  else if (!parsed.stage) problem = `工作区名中的阶段“${parsed.rawStage}”不是 ODD 阶段词`;
  else current = parsed.stage;

  const paused = current === '暂停';
  const anchor: OddStage | null = paused ? input.lastStage : current;
  const anchorIndex = anchor ? ODD_MAIN_STAGES.indexOf(anchor) : -1;
  const reworkCount = new Map<OddStage, number>();
  for (const entry of input.rework) reworkCount.set(entry.from, (reworkCount.get(entry.from) ?? 0) + 1);

  const items = ODD_MAIN_STAGES.map((stage, index) => {
    let state: 'done' | 'active' | 'pending' = 'pending';
    if (anchorIndex >= 0) {
      if (index < anchorIndex) state = 'done';
      else if (index === anchorIndex) state = stage === '已完成' ? 'done' : (paused ? 'pending' : 'active');
    }
    return { stage, state, rework: reworkCount.get(stage) ?? 0 };
  });

  const repos = Object.keys(input.repoStages).sort().map(repo => ({
    repo,
    phases: (['build', 'test', 'release'] as const).flatMap(phase => {
      const record = input.repoStages[repo]?.[phase];
      return record ? [{ phase, status: record.status, ...(record.note ? { note: record.note } : {}), ...(record.url ? { url: record.url } : {}) }] : [];
    }),
  }));

  return { items, current, paused, problem, repos };
}

/** 需求文件要记下的 `lastStage`：当前阶段不是“暂停”时取当前阶段，否则保持原值。 */
export function nextLastStage(current: OddStage | null, previous: OddStage | null): OddStage | null {
  return current && current !== '暂停' ? current : previous;
}
