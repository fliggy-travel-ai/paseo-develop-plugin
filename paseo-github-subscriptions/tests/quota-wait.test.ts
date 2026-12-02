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
  // 到期：开着为正在继续；关着为已恢复，标签保留，可以补开自动继续。
  const due = now + 3600_000 + GRACE;
  assert.equal(deriveQuotaWait({ ...base, job, now: due })!.phase, 'resuming');
  assert.deepEqual(deriveQuotaWait({ ...base, job, now: due, autoResume: false }), { agentId: 'a', phase: 'recovered', retryAt: due, autoResume: false });
  assert.deepEqual(deriveQuotaWait({ ...base, job: { ...job, phase: 'sending' } }), { agentId: 'a', phase: 'resuming', retryAt: null, autoResume: true });
  // 只有检测记录：原文重置时间未到时为预计恢复，否则等待确认；超过补查期限不再显示。
  const detection = { agentId: 'a', detectedAt: now, hintResetAt: now + 600_000 };
  assert.deepEqual(deriveQuotaWait({ ...base, detection }), { agentId: 'a', phase: 'estimated', retryAt: now + 600_000 + GRACE, autoResume: true });
  assert.equal(deriveQuotaWait({ ...base, detection, now: now + 700_000 })!.phase, 'checking');
  assert.equal(deriveQuotaWait({ ...base, detection: { ...detection, hintResetAt: null } })!.phase, 'checking');
  assert.equal(deriveQuotaWait({ ...base, detection, now: now + 7 * 3600_000 }), null);
  // 任务优先于检测记录。
  assert.equal(deriveQuotaWait({ ...base, job, detection })!.retryAt, now + 3600_000 + GRACE);
});

async function withCli(run: (ctx: {
  dir: string; state: string; clock: { now: number };
  usage(reply: unknown): void; snapshot(status: string): void; listed(agents: unknown[]): void; sent(): number;
  logs(items: unknown[], plain: string): void;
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
  put('logs.json', { items: [{ type: 'assistant_message', text: TEXT_WITH_RESET }] });
  put('snapshot.json', { Id: 'a1', Status: 'idle', Archived: false, UpdatedAt: new Date(now).toISOString(), PendingPermissions: [] });
  writeFileSync(join(dir, 'paseo'), `#!/usr/bin/env node
const fs=require('fs'),p=require('path'),d=process.env.PASEO_HOME,c=process.argv[2],r=n=>fs.readFileSync(p.join(d,n),'utf8');
if(c==='usage')console.log(r('usage.json'));
else if(c==='inspect'){const s=JSON.parse(r('snapshot.json'));s.Id=process.argv[3];console.log(JSON.stringify(s));}
else if(c==='ls')console.log(r('ls.json'));
else if(c==='logs'){
  if(process.argv.includes('--json')){
    const tail = Number(process.argv[process.argv.indexOf('--tail')+1]);
    const {items} = JSON.parse(r('logs.json'));
    console.log(JSON.stringify({items:items.slice(-tail)}));
  }else console.log(r('logs.txt'));
}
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
      logs: (items, plain) => { put('logs.json', { items }); put('logs.txt', plain); },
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
    assert.deepEqual(service.waitState('a1'), { agentId: 'a1', phase: 'estimated', retryAt: hint, autoResume: false });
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

test('自动继续关着：到期后标签保留为已恢复，不发送；补开后下一次检查只发送一次，标签消失', async () => {
  await withCli(async ({ clock, usage, sent }) => {
    usage(exhausted());
    const service = new ResumeService();
    await service.consider('a1', TEXT);
    assert.equal(service.waitState('a1')!.autoResume, false);
    clock.now = now + 3600_000 + GRACE;
    await service.tick();
    assert.deepEqual(service.waitState('a1'), { agentId: 'a1', phase: 'recovered', retryAt: now + 3600_000 + GRACE, autoResume: false });
    assert.equal(sent(), 0);
    service.setEnabled('a1', true);
    assert.equal(service.waitState('a1')!.phase, 'resuming');
    await service.tick();
    await service.tick();
    assert.equal(sent(), 1);
    assert.equal(service.waitState('a1'), null);
    service.stop();
  });
});

test('自动继续关着、额度已恢复：会话开始新一轮后标签消失', async () => {
  await withCli(async ({ clock, usage }) => {
    usage(exhausted());
    const service = new ResumeService();
    await service.consider('a1', TEXT);
    clock.now = now + 3600_000 + GRACE + 60_000;
    assert.equal(service.waitState('a1')!.phase, 'recovered');
    await service.cancel('a1');
    assert.equal(service.waitState('a1'), null);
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

test('启动扫描只看最后一条消息，较早的额度和工具条目中的引文都不触发等待', async () => {
  await withCli(async ({ dir, listed, logs }) => {
    listed([{ id: 'a1', provider: 'claude', status: 'idle' }]);
    logs([
      { type: 'assistant_message', text: TEXT_WITH_RESET },
      { type: 'notification', message: '本轮工作已处理' },
      { type: 'tool_call', detail: { output: TEXT_WITH_RESET } },
    ], TEXT_WITH_RESET);
    const service = new ResumeService({ directory: join(dir, 'scan-quota') });
    try {
      await service.start();
      assert.equal(service.waitState('a1'), null);
      assert.equal(existsSync(join(dir, 'scan-quota', 'detections.json')), false);
    } finally { service.stop(); }
  });
});

test('启动扫描识别最后一条出错消息，忽略其后的工具条目', async () => {
  await withCli(async ({ listed, logs }) => {
    listed([{ id: 'a1', provider: 'claude', status: 'idle' }]);
    logs([
      { type: 'assistant_message', text: '正在处理' },
      { type: 'error', message: TEXT_WITH_RESET },
      ...Array.from({ length: 100 }, () => ({ type: 'tool_call', detail: { output: '夹具工具输出' } })),
    ], '夹具工具输出');
    const service = new ResumeService();
    try {
      await service.start();
      assert.equal(service.waitState('a1')?.phase, 'estimated');
    } finally { service.stop(); }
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
    assert.equal(service.waitState('a1')!.phase, 'estimated');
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
    assert.equal(service.waitState('a1')!.phase, 'estimated');
    writeFileSync(join(dir, 'release-1'), '');
    await fresh;
    assert.equal(service.waitState('a1')!.phase, 'estimated');
    service.stop();
  });
});

test('重启时列出会话失败：保留旧检测记录，下一次检查重试列出，成功后按规则清理', async () => {
  await withCli(async ({ dir, state, listed }) => {
    const first = new ResumeService();
    await first.consider('gone', TEXT_WITH_RESET);
    first.stop();
    assert.ok(existsSync(join(state, 'detections.json')));
    const put = writeFileSync;
    put(join(dir, 'ls.json'), 'not json');
    const restarted = new ResumeService();
    await restarted.start();
    assert.deepEqual(restarted.waitStates().map(wait => wait.agentId), ['gone']);
    listed([]);
    await restarted.tick();
    assert.deepEqual(restarted.waitStates(), []);
    assert.deepEqual(JSON.parse(readFileSync(join(state, 'detections.json'), 'utf8')), []);
    restarted.stop();
  });
});

test('重启时单个会话检查失败：保留它的检测记录', async () => {
  await withCli(async ({ dir, listed }) => {
    const first = new ResumeService();
    await first.consider('a1', TEXT_WITH_RESET);
    first.stop();
    listed([{ id: 'a1', provider: 'claude', status: 'idle' }]);
    writeFileSync(join(dir, 'snapshot.json'), 'not json');
    const restarted = new ResumeService();
    await restarted.start();
    assert.deepEqual(restarted.waitStates().map(wait => wait.agentId), ['a1']);
    restarted.stop();
  });
});

test('jobs.json 损坏：报错并保留原文件，不排任务、不发送、不写盘；设置页显示原因', async () => {
  await withCli(async ({ state, usage, clock, sent }) => {
    usage(exhausted());
    mkdirSync(state, { recursive: true, mode: 0o700 });
    const file = join(state, 'jobs.json');
    writeFileSync(file, '[{broken', { mode: 0o600 });
    writeFileSync(join(state, 'detections.json'), JSON.stringify([{ agentId: 'old', detectedAt: now, hintResetAt: null }]), { mode: 0o600 });
    const errors: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => { errors.push(args.join(' ')); };
    const service = new ResumeService({ autoResumeDefault: () => true });
    try {
      await service.start();
      await service.consider('a1', TEXT_WITH_RESET);
      await service.cancel('a1');
      clock.now = now + 3600_000 + GRACE;
      await service.tick();
    } finally {
      service.stop();
      console.error = original;
    }
    assert.equal(readFileSync(file, 'utf8'), '[{broken');
    assert.equal(service.waitState('a1'), null);
    assert.equal(service.pendingCount(), 0);
    assert.equal(sent(), 0);
    assert.ok(errors.some(line => line.includes('jobs.json 已损坏')));
    assert.match(service.problem() ?? '', /jobs\.json.*自动继续已停止/);
    assert.deepEqual(service.waitStates(), []);
    assert.deepEqual(JSON.parse(readFileSync(join(state, 'detections.json'), 'utf8')).map((entry: { agentId: string }) => entry.agentId), ['old']);
  });
});

test('选择文件损坏：保存选择时报错，保留原文件和原内存状态', async () => {
  await withCli(async ({ state }) => {
    mkdirSync(state, { recursive: true, mode: 0o700 });
    writeFileSync(join(state, 'enabled-agents.json'), '{broken', { mode: 0o600 });
    const service = new ResumeService();
    const original = console.error;
    console.error = () => {};
    try { await service.start(); } finally { console.error = original; }
    assert.throws(() => service.setEnabled('a1', true), /已损坏/);
    assert.equal(service.isEnabled('a1'), false);
    assert.equal(readFileSync(join(state, 'enabled-agents.json'), 'utf8'), '{broken');
    assert.equal(existsSync(join(state, 'disabled-agents.json')), false);
    await service.forget('a1');
    assert.equal(readFileSync(join(state, 'enabled-agents.json'), 'utf8'), '{broken');
    assert.match(service.problem() ?? '', /enabled-agents\.json/);
    service.stop();
  });
});

test('停止后不写状态文件：保存选择报错，取消任务和发送结束都不写盘', async () => {
  await withCli(async ({ dir, state, usage, clock }) => {
    usage(exhausted());
    const service = new ResumeService({ autoResumeDefault: () => true });
    await service.consider('a1', TEXT);
    await service.consider('a2', TEXT);
    const jobs = join(state, 'jobs.json');
    const before = readFileSync(jobs, 'utf8');
    // 发送命令等放行文件出现才返回，期间停止插件。
    writeFileSync(join(dir, 'paseo'), `#!/usr/bin/env node
const fs=require('fs'),p=require('path'),d=process.env.PASEO_HOME,c=process.argv[2];
if(c==='inspect'){const s=JSON.parse(fs.readFileSync(p.join(d,'snapshot.json'),'utf8'));s.Id=process.argv[3];console.log(JSON.stringify(s));}
else if(c==='logs')console.log(fs.readFileSync(p.join(d,'logs.json'),'utf8'));
else if(c==='send'){fs.appendFileSync(p.join(d,'sending'),'x');const t=setInterval(()=>{if(fs.existsSync(p.join(d,'release'))){clearInterval(t);console.log('{}');}},20);}
else console.log('[]');`, { mode: 0o755 });
    clock.now = now + 3600_000 + GRACE;
    const ticking = service.tick();
    for (let i = 0; i < 200 && !existsSync(join(dir, 'sending')); i += 1) await new Promise(resolve => setTimeout(resolve, 20));
    const sending = readFileSync(jobs, 'utf8');
    assert.notEqual(sending, before);
    service.stop();
    writeFileSync(join(dir, 'release'), '');
    await ticking;
    assert.equal(readFileSync(jobs, 'utf8'), sending);
    await service.cancel('a2');
    assert.equal(readFileSync(jobs, 'utf8'), sending);
    assert.throws(() => service.setEnabled('a1', false), /已停止/);
    assert.equal(existsSync(join(state, 'disabled-agents.json')), false);
  });
});
