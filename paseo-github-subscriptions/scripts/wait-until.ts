/**
 * 等到一个带时区的时刻再返回。用于“等额度重置后再核对”之类的步骤。
 *
 *   node --experimental-strip-types scripts/wait-until.ts <带时区的 ISO 8601 时间>
 *
 * 例如 2026-12-01T18:20:30Z 或 2026-12-02T02:20:30+08:00。不带时区时报错退出（退出码 2），
 * 因为不带时区的时刻按本机时区解释，本机时区与 Provider 所在时区不同就会提前或推后。
 * 开始时打印目标时刻，结束时打印当前时刻，都同时写 UTC 和本机时间。
 */
import { describeInstant, parseZonedInstant, waitUntil } from './wait-until-lib.ts';

const args = process.argv.slice(2);
if (args.length !== 1) {
  console.error('用法：wait-until.ts <带时区的 ISO 8601 时间>，例如 2026-12-01T18:20:30Z');
  process.exit(2);
}
let target: number;
try { target = parseZonedInstant(args[0]!); }
catch (error) { console.error(`错误：${error instanceof Error ? error.message : String(error)}`); process.exit(2); }

const start = Date.now();
console.log(`目标时刻：${describeInstant(target)}`);
if (target <= start) console.log('目标时刻已经过去，立即返回。');
else console.log(`还要等 ${Math.ceil((target - start) / 1000)} 秒。`);
const reached = await waitUntil(target, { now: () => Date.now(), sleep: ms => new Promise(resolve => setTimeout(resolve, ms)) });
console.log(`已到时刻：${describeInstant(reached)}`);
