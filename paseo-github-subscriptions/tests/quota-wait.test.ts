import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deriveQuotaWait, ResumeService } from '../server/modules/usage-claude-accounts/resume.ts';

const now = Date.parse('2026-10-30T12:00:00Z');
const GRACE = 30_000;
const exhausted = (usedPct = 100) => [{ sourceId: 'claude', report: { status: 'available', windows: [{ id: 'five_hour', usedPct, resetsAt: '2026-10-30T13:00:00Z' }] } }];
const TEXT_WITH_RESET = "You've hit your 5-hour limit · resets 1:30pm (UTC)";
const TEXT = "You've hit your 5-hour limit";

test('deriveQuotaWait：任务、发送中、检测记录和过期的组合', () => {
  const job = { agentId: 'a', resetAt: now + 3600_000, updatedAt: 'u', phase: 'pending' as const };
  const base = { agentId: 'a', job: undefined, detection: undefined, autoResume: true, now };
  assert.equal(deriveQuotaWait(base), null);
  assert.deepEqual(deriveQuotaWait({ ...base, job }), { agentId: 'a', phase: 'waiting', retryAt: now + 3600_000 + GRACE, autoResume: true });
  assert.deepEqual(deriveQuotaWait({ ...base, job, autoResume: false }), { agentId: 'a', phase: 'waiting', retryAt: now + 3600_000 + GRACE, autoResume: false });
  // 到期：开着显示正在继续；关着视为额度已恢复，不再显示。
  const due = now + 3600_000 + GRACE;
  assert.equal(deriveQuotaWait({ ...base, job, now: due })!.phase, 'resuming');
  assert.equal(deriveQuotaWait({ ...base, job, now: due, autoResume: false }), null);
  assert.deepEqual(deriveQuotaWait({ ...base, job: { ...job, phase: 'sending' } }), { agentId: 'a', phase: 'resuming', retryAt: null, autoResume: true });
  // 只有检测记录：原文重置时间未到时倒计时，否则等待确认；超过补查期限不再显示。
  const detection = { agentId: 'a', detectedAt: now, hintResetAt: now + 600_000 };
  assert.deepEqual(deriveQuotaWait({ ...base, detection }), { agentId: 'a', phase: 'waiting', retryAt: now + 600_000 + GRACE, autoResume: true });
  assert.equal(deriveQuotaWait({ ...base, detection, now: now + 700_000 })!.phase, 'checking');
  assert.equal(deriveQuotaWait({ ...base, detection: { ...detection, hintResetAt: null } })!.phase, 'checking');
  assert.equal(deriveQuotaWait({ ...base, detection, now: now + 7 * 3600_000 }), null);
  // 任务优先于检测记录。
  assert.equal(deriveQuotaWait({ ...base, job, detection })!.retryAt, now + 3600_000 + GRACE);
});

async function withCli(run: (ctx: {
  dir: string; state: string; clock: { now: number };
  usage(reply: unknown): void; snapshot(status: string): void; listed(agents: unknown[]): void; sent(): number;
}) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'quota-wait-'));
  const oldHome = process.env.PASEO_HOME, oldCli = process.env.PASEO_CLI, oldNow = Date.now;
  const clock = { now };
  Date.now = () => clock.now;
  process.env.PASEO_HOME = dir;
  process.env.PASEO_CLI = join(dir, 'paseo');
  const put = (name: string, value: unknown) => writeFileSync(join(dir, name), typeof value === 'string' ? value : JSON.stringify(value));
  put('usage.json', exhausted(99));
  put('ls.json', []);
  put('logs.txt', TEXT_WITH_RESET);
  put('snapshot.json', { Id: 'a1', Status: 'idle', Archived: false, UpdatedAt: new Date(now).toISOString(), PendingPermissions: [] });
  writeFileSync(join(dir, 'paseo'), `#!/usr/bin/env node
const fs=require('fs'),p=require('path'),d=process.env.PASEO_HOME,c=process.argv[2],r=n=>fs.readFileSync(p.join(d,n),'utf8');
if(c==='usage')console.log(r('usage.json'));
else if(c==='inspect'){const s=JSON.parse(r('snapshot.json'));s.Id=process.argv[3];console.log(JSON.stringify(s));}
else if(c==='ls')console.log(r('ls.json'));
else if(c==='logs')console.log(r('logs.txt'));
else if(c==='send'){fs.appendFileSync(p.join(d,'sent'),'x');console.log('{}');}
else process.exit(1);`, { mode: 0o755 });
  try {
    await run({
      dir,
      state: join(dir, 'claude-quota-resume'),
      clock,
      usage: reply => put('usage.json', reply),
      snapshot: status => put('snapshot.json', { Id: 'a1', Status: status, Archived: false, UpdatedAt: new Date(now).toISOString(), PendingPermissions: [] }),
      listed: agents => put('ls.json', agents),
      sent: () => existsSync(join(dir, 'sent')) ? readFileSync(join(dir, 'sent'), 'utf8').length : 0,
    });
  } finally {
    Date.now = oldNow;
    if (oldHome === undefined) delete process.env.PASEO_HOME; else process.env.PASEO_HOME = oldHome;
    if (oldCli === undefined) delete process.env.PASEO_CLI; else process.env.PASEO_CLI = oldCli;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('额度用尽但重置时间未确认：记录检测结果并写盘，标签按原文时间倒计时；新轮次清除', async () => {
  await withCli(async ({ state }) => {
    const service = new ResumeService();
    await service.consider('a1', TEXT_WITH_RESET);
    assert.equal(service.retryAt('a1'), null);
    const hint = Date.parse('2026-10-30T13:30:00Z') + GRACE;
    assert.deepEqual(service.waitState('a1'), { agentId: 'a1', phase: 'waiting', retryAt: hint, autoResume: false });
    assert.deepEqual(service.waitStates().map(wait => wait.agentId), ['a1']);
    const file = join(state, 'detections.json');
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [{ agentId: 'a1', detectedAt: now, hintResetAt: Date.parse('2026-10-30T13:30:00Z') }]);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(state).mode & 0o777, 0o700);
    // 用户改了开关，状态立即反映。
    service.setEnabled('a1', true);
    assert.equal(service.waitState('a1')!.autoResume, true);
    // 会话开始新轮次（已继续）：标签消失，记录删除。
    await service.cancel('a1');
    assert.equal(service.waitState('a1'), null);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), []);
    service.stop();
  });
});

test('原文没有重置时间：显示等待确认；原文时间已过（扫描旧会话）不当作次日倒计时', async () => {
  await withCli(async ({ clock }) => {
    const service = new ResumeService();
    await service.consider('a1', TEXT);
    assert.deepEqual(service.waitState('a1'), { agentId: 'a1', phase: 'checking', retryAt: null, autoResume: false });
    clock.now = Date.parse('2026-10-30T14:00:00Z');
    await service.consider('a2', TEXT_WITH_RESET);
    assert.equal(service.waitState('a2')!.phase, 'checking');
    service.stop();
  });
});

test('确认重置时间后按任务倒计时；到期发送后标签消失，检测记录一并删除', async () => {
  await withCli(async ({ clock, usage, state, sent }) => {
    usage(exhausted());
    const service = new ResumeService({ autoResumeDefault: () => true });
    await service.consider('a1', TEXT_WITH_RESET);
    assert.deepEqual(service.waitState('a1'), { agentId: 'a1', phase: 'waiting', retryAt: now + 3600_000 + GRACE, autoResume: true });
    clock.now = now + 3600_000 + GRACE;
    assert.equal(service.waitState('a1')!.phase, 'resuming');
    await service.tick();
    assert.equal(sent(), 1);
    assert.equal(service.waitState('a1'), null);
    assert.deepEqual(JSON.parse(readFileSync(join(state, 'detections.json'), 'utf8')), []);
    service.stop();
  });
});

test('自动继续关着：到期后视为额度已恢复，标签消失，不发送', async () => {
  await withCli(async ({ clock, usage, sent }) => {
    usage(exhausted());
    const service = new ResumeService();
    await service.consider('a1', TEXT);
    assert.equal(service.waitState('a1')!.autoResume, false);
    clock.now = now + 3600_000 + GRACE;
    await service.tick();
    assert.equal(service.waitState('a1'), null);
    assert.equal(sent(), 0);
    service.stop();
  });
});

test('会话已在运行：既不排任务也不补查，不显示标签', async () => {
  await withCli(async ({ usage, snapshot }) => {
    usage(exhausted());
    snapshot('running');
    const service = new ResumeService();
    await service.consider('a1', TEXT);
    assert.equal(service.waitState('a1'), null);
    service.stop();
  });
});

test('重启：仍在等额度的会话保留原检测时间；已不在等额度的会话的记录被清除', async () => {
  await withCli(async ({ state, listed }) => {
    const first = new ResumeService();
    await first.consider('a1', TEXT_WITH_RESET);
    await first.consider('gone', TEXT_WITH_RESET);
    first.stop();
    listed([{ id: 'a1', provider: 'claude', status: 'idle' }]);
    const restarted = new ResumeService();
    await restarted.start();
    restarted.stop();
    assert.deepEqual(restarted.waitStates().map(wait => wait.agentId), ['a1']);
    const saved = JSON.parse(readFileSync(join(state, 'detections.json'), 'utf8'));
    assert.deepEqual(saved.map((entry: { agentId: string }) => entry.agentId), ['a1']);
    assert.equal(saved[0].detectedAt, now);
  });
});

test('检测记录文件损坏：报错并保留原内容，本次只在内存中记录', async () => {
  await withCli(async ({ state }) => {
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const file = join(state, 'detections.json');
    writeFileSync(file, '{broken', { mode: 0o600 });
    const errors: unknown[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { errors.push(args.join(' ')); };
    const service = new ResumeService();
    try {
      await service.start();
      await service.consider('a1', TEXT_WITH_RESET);
    } finally {
      service.stop();
      console.error = original;
    }
    assert.equal(service.waitState('a1')!.phase, 'waiting');
    assert.equal(readFileSync(file, 'utf8'), '{broken');
    assert.ok(errors.some(line => String(line).includes('已损坏')));
  });
});

test('旧一轮的检查在新一轮检查进行中结束：不删除新一轮的检测记录', async () => {
  await withCli(async ({ dir }) => {
    // 每次 usage 调用等到对应的放行文件出现才返回，由测试决定返回顺序。
    writeFileSync(join(dir, 'paseo'), `#!/usr/bin/env node
const fs=require('fs'),p=require('path'),d=process.env.PASEO_HOME,c=process.argv[2];
if(c==='usage'){const f=p.join(d,'calls');const n=fs.existsSync(f)?fs.readFileSync(f,'utf8').length:0;fs.appendFileSync(f,'x');const gate=p.join(d,'release-'+n);const t=setInterval(()=>{if(fs.existsSync(gate)){clearInterval(t);console.log(fs.readFileSync(p.join(d,'usage.json'),'utf8'));}},20);}
else if(c==='inspect')console.log(fs.readFileSync(p.join(d,'snapshot.json'),'utf8'));
else console.log('[]');`, { mode: 0o755 });
    const until = async (check: () => boolean) => { for (let i = 0; i < 200 && !check(); i += 1) await new Promise(resolve => setTimeout(resolve, 20)); };
    const calls = () => existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').length : 0;
    const service = new ResumeService();
    const old = service.consider('a1', TEXT);
    await until(() => calls() === 1);
    await service.cancel('a1');
    const fresh = service.consider('a1', TEXT_WITH_RESET);
    await until(() => calls() === 2);
    writeFileSync(join(dir, 'release-0'), '');
    await old;
    assert.equal(service.waitState('a1')!.phase, 'waiting');
    writeFileSync(join(dir, 'release-1'), '');
    await fresh;
    assert.equal(service.waitState('a1')!.phase, 'waiting');
    service.stop();
  });
});
