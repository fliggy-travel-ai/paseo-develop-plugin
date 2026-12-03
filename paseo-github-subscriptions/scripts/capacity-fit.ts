/** 按套餐拟合样本，输出建议值和留出误差，不修改运行配置。 */
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { capacityStages } from '../shared/capacity.ts';
import { HOUR, stageRates } from '../server/modules/capacity/stage-model.ts';
import { parseCapacitySampleRows, sampledStage, type CapacitySample } from '../server/modules/capacity/samples.ts';

type Point = { x: number[]; y: number };
const dot = (a: number[], b: number[]) => a.reduce((sum, value, i) => sum + value * b[i]!, 0);
const signs = (sample: CapacitySample) => sample.sessions.map(session => JSON.stringify([session.hostId, session.id, sampledStage(session)])).sort().join('\n');

const directory = process.argv[2];
if (!directory) throw Error('用法：capacity-fit.ts <容量采样目录>');
const files = (await readdir(directory)).filter(file => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(file)).sort();
const samples = new Map<string, CapacitySample>();
const observations: Record<'max' | 'pro', Point[]> = { max: [], pro: [] };
for (const file of files) {
  for (const row of parseCapacitySampleRows(await readFile(join(directory, file), 'utf8'))) {
    for (const account of row.accounts) {
      const previous = samples.get(account.key);
      samples.set(account.key, account);
      if (!previous || !account.error || account.tier !== previous.tier || account.fetchedAt <= previous.fetchedAt
        || previous.fiveHour.resetsAt !== account.fiveHour.resetsAt || signs(previous) !== signs(account) || !account.sessions.length) continue;
      const hours = (account.fetchedAt - previous.fetchedAt) / HOUR;
      const x = capacityStages.map(stage => account.sessions.filter(session => sampledStage(session) === stage).length * previous.calibration.scale);
      if (!x.some(Boolean)) continue;
      const y = Math.max(0, account.error.actual / hours - previous.calibration.background);
      observations[account.tier].push({ x, y });
    }
  }
}

for (const tier of ['max', 'pro'] as const) {
  const points = observations[tier];
  const cut = Math.floor(points.length * 0.8);
  const training = points.slice(0, cut);
  const heldOut = points.slice(cut);
  const columns = capacityStages.map((_, index) => training.map(point => point.x[index]!));
  // Gram–Schmidt 检查样本能否区分三个阶段。
  const basis: number[][] = [];
  for (const column of columns) {
    const residual = basis.reduce((vector, unit) => {
      const projection = dot(vector, unit);
      return vector.map((value, index) => value - projection * unit[index]!);
    }, column);
    const norm = Math.sqrt(dot(residual, residual));
    if (norm > 1e-8) basis.push(residual.map(value => value / norm));
  }
  if (points.length < 30 || basis.length < capacityStages.length || heldOut.length < 3) {
    console.log(JSON.stringify({ tier, samples: points.length, rank: basis.length, proposed: null, reason: '有效样本或阶段分布不足' }));
    continue;
  }
  const defaults = stageRates(tier);
  const initial = capacityStages.map(stage => defaults[stage]);
  const fitted = [...initial];
  for (let round = 0; round < 1000; round++) {
    let largest = 0;
    for (let j = 0; j < fitted.length; j++) {
      const column = columns[j]!;
      const residual = training.map(({ x, y }) => y - dot(x, fitted));
      const next = Math.max(0, fitted[j]! + dot(column, residual) / dot(column, column));
      largest = Math.max(largest, Math.abs(next - fitted[j]!));
      fitted[j] = next;
    }
    if (largest < 1e-7) break;
  }
  const mae = (values: number[]) => heldOut.reduce((sum, point) => sum + Math.abs(point.y - dot(point.x, values)), 0) / heldOut.length;
  console.log(JSON.stringify({
    tier, samples: points.length, heldOut: heldOut.length, rank: basis.length,
    proposed: Object.fromEntries(capacityStages.map((stage, index) => [stage, fitted[index]])),
    heldOutMaeBefore: mae(initial), heldOutMaeAfter: mae(fitted),
  }));
}
