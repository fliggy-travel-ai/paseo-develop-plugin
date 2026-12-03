/** 导出当前容量输入，或用这个检出中的算法试算同一份输入。 */
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { capacityReplayInput, capacityReplaySchema, type CapacityReplay } from '../shared/capacity-replay.ts';
import { MAIN_PLUGIN_ID } from '../shared/instances.ts';
import { calculate } from '../server/modules/capacity/model.ts';
import { estimateCapacity, type StageValues } from '../server/modules/capacity/stage-model.ts';

type Seats = CapacityReplay['rows'][number]['baseline'];
const mergeStage = (a: StageValues, b: StageValues, merge: (left: number, right: number) => number) => ({
  heavy: merge(a.heavy, b.heavy), medium: merge(a.medium, b.medium), light: merge(a.light, b.light),
});
const sum = (a: number, b: number) => a + b;
const combine = (a: Seats, b: Seats, merge: (left: number, right: number) => number): Seats => ({
  legacy: a.legacy + b.legacy, stage: a.stage && b.stage ? mergeStage(a.stage, b.stage, merge) : a.stage ?? b.stage,
});

function compare(input: CapacityReplay) {
  const accounts = new Map<string, { deployed: Seats; candidate: Seats }>();
  for (const { account, legacy, stage, baseline } of input.rows) {
    const result = calculate(legacy);
    const candidate: Seats = { legacy: result.canAdd, stage: stage ? estimateCapacity({
      ...stage, account: result, key: account, now: legacy.now,
    }).canAddByStage : null };
    const previous = accounts.get(account);
    accounts.set(account, previous ? {
      deployed: combine(previous.deployed, baseline, Math.max), candidate: combine(previous.candidate, candidate, Math.max),
    } : { deployed: baseline, candidate });
  }
  const rows = [...accounts].map(([account, seats]) => ({ account, ...seats }));
  const total = (side: 'deployed' | 'candidate') => rows.reduce((acc, row) => combine(acc, row[side], sum), { legacy: 0, stage: null } as Seats);
  return { generatedAt: input.generatedAt, deployedAlgorithm: input.algorithm, coverage: input.comparison,
    accounts: rows, total: { deployed: total('deployed'), candidate: total('candidate') } };
}

const [command, file, ...rest] = process.argv.slice(2);
if (command === 'export' && !file) {
  try {
    const { connectDaemon } = await import('../server/daemon.ts');
    const daemon = await connectDaemon(process.env.PASEO_HOME ?? join(homedir(), '.paseo'));
    try {
      const result = await daemon.client.invokePluginRpc(MAIN_PLUGIN_ID, capacityReplayInput.name, {});
      console.log(JSON.stringify(capacityReplaySchema.parse(result)));
    } finally { await daemon.close(); }
  } catch {
    console.error('无法导出容量输入。请确认本机插件支持 capacity.replay-input，且容量模块正在运行。');
    process.exitCode = 1;
  }
} else if (command === 'compare' && file && !rest.length) {
  try {
    const input = capacityReplaySchema.parse(JSON.parse(await readFile(file, 'utf8')));
    if (!input.rows.length) throw Error('没有容量账号');
    console.log(JSON.stringify(compare(input), null, 2));
  } catch {
    console.error('容量试算失败。请核对快照版本、输入完整性和候选算法。');
    process.exitCode = 1;
  }
} else {
  console.error('用法：capacity-compare.ts export 或 capacity-compare.ts compare <快照文件>');
  process.exitCode = 1;
}
