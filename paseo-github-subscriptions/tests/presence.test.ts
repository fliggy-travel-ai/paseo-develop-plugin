import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AgentPermissionRequest } from '@getpaseo/protocol/agent-types';
import { AgentPermissionResponseSchema } from '@getpaseo/protocol/messages';
import { ProviderInputSchema } from '@getpaseo/plugin/server/provider';
import { PresenceRuntime, type PresencePort, type QuestionAgent } from '../server/presence.ts';
import type { PresenceObservation } from '../shared/presence.ts';
import {
  classifyAudience,
  DEFAULT_LOCAL_CONFIRM_KEYWORDS,
  extractQuestionPrompts,
  nativePrompts,
  nativeResponse,
  ownerOnlyReason,
  toEscalationPrompts,
  validateAnswers,
} from '../server/questions.ts';
import { summarizeWebAnswer, WebRequestLedger } from '../server/web-request/ledger.ts';
import { isQuestionTodo, QuestionSchema, type BrowserQuestion, type Question } from '../shared/presence.ts';
import type { SpeechResult } from '../shared/speech.ts';

const prompt = { question: '先验证哪个模块？', header: '验证范围', multiSelect: false, options: [{ label: '当前模块（推荐）', description: '', recommended: true }, { label: '所有模块', description: '', recommended: false }] };
const request = (): AgentPermissionRequest => ({ id: 'request-one', provider: 'claude', kind: 'question', name: 'AskUserQuestion', input: { questions: [structuredClone(prompt)] } });
const agent = (): QuestionAgent => ({ id: 'agent-one', title: '实现插件', pendingPermissions: [request()] });
const webpage = (sessionId = 'session_one'): BrowserQuestion => ({ id: 'web-question', sessionId, fingerprint: 'stable-fingerprint', prompts: [structuredClone(prompt)] });
const sessions = [{ sessionId: 'session_one', title: '网页开发', url: 'https://claude.ai/code/session_one' }, { sessionId: 'session_two', title: '另一网页', url: 'https://claude.ai/code/session_two' }];
const answer = { [prompt.question]: [prompt.options[0].label] };

test('classifyAudience 与 ownerOnlyReason：按优先级识别 7 类仅限本人确认问题，合并与发布不标 ownerOnly', () => {
  // 1. 最终验收标 final_acceptance，但合并与发布不标 ownerOnly
  for (const question of ['验收方式如何选择？', '按现在的证据验收（推荐）']) {
    const prompts = [{ ...prompt, question }];
    const aud = classifyAudience(prompts);
    assert.equal(aud.ownerOnly, true, question);
    assert.equal(aud.category, 'final_acceptance', question);
    assert.match(ownerOnlyReason(prompts) ?? '', /最终验收/);
  }
  for (const question of ['记为已知限制，先合并（推荐）', '是否合并 PR #1706？', 'Merge pull request after checks?', '发布到哪个环境？']) {
    const prompts = [{ ...prompt, question }];
    assert.deepEqual(classifyAudience(prompts), { ownerOnly: false, category: null, reason: null }, question);
    assert.equal(ownerOnlyReason(prompts), null, question);
    assert.deepEqual(
      nativeResponse({ ...request(), input: { questions: prompts } }, { [question]: [prompt.options[0].label] }),
      { behavior: 'allow', updatedInput: { answers: { [question]: prompt.options[0].label } } },
    );
  }

  // 2. 优先级顺序：daily_task > retro_review > local_confirm > final_acceptance > login_verification > payment > destructive_cleanup
  assert.deepEqual(
    classifyAudience([{ ...prompt, question: '请审阅复盘并删除旧目录' }], {
      workspaceTitle: '【每日】屎山代码清理',
    }),
    { ownerOnly: true, category: 'daily_task', reason: '每日任务弹窗须 Yang 本人查看' },
  );
  for (const title of ['【每周】产品交互文案易用性分析', '【每月】月度复盘汇总']) {
    assert.deepEqual(
      classifyAudience([{ ...prompt, question: '请确认继续执行吗？' }], { workspaceTitle: title }),
      { ownerOnly: true, category: 'daily_task', reason: '周期任务弹窗须 Yang 本人查看' },
      title,
    );
  }
  assert.equal(
    classifyAudience([prompt], { agentLabels: { 'paseo.schedule-id': 'sched_daily_1' } }).category,
    'daily_task',
  );
  assert.equal(
    classifyAudience([prompt], { parentLabels: { 'paseo.schedule-id': 'sched_daily_parent' } }).category,
    'daily_task',
  );
  assert.deepEqual(
    classifyAudience([{ ...prompt, question: '是否删除旧分支？' }], {
      workspaceTitle: '1808【复盘待审】问答与通知',
    }),
    { ownerOnly: true, category: 'retro_review', reason: '问题涉及复盘审阅，请用户本人确认' },
  );
  assert.equal(
    classifyAudience([{ ...prompt, question: '请对本次复盘结论提出审阅意见或通过' }]).category,
    'retro_review',
  );
  for (const kw of DEFAULT_LOCAL_CONFIRM_KEYWORDS) {
    const aud = classifyAudience([{ ...prompt, question: `系统弹窗提示：${kw}，请确认后继续` }]);
    assert.equal(aud.ownerOnly, true, kw);
    assert.equal(aud.category, 'local_confirm', kw);
  }
  assert.equal(
    classifyAudience([{ ...prompt, question: '请在宿主机点击自定义按钮' }], { localKeywords: ['自定义按钮'] }).category,
    'local_confirm',
  );
});

test('人工回答完成自动移出，未知结果继续保留', async () => {
  const setup = await fixture();
  try {
    setup.agents.push(agent()); await setup.runtime.refresh();
    const question = setup.runtime.snapshot().questions[0];
    await setup.runtime.answer({ id: question.id, answers: answer });
    const completed = setup.runtime.snapshot().questions[0];
    assert.equal(isQuestionTodo(completed), false);
    assert.equal(completed.answer?.source, 'user');
    assert.deepEqual(completed.answer?.answers, answer);
    assert.equal(isQuestionTodo({ ...completed, state: 'submitted' }), true);
    assert.equal(isQuestionTodo({ ...completed, state: 'unknown' }), true);
  } finally { await setup.close(); }
});

test('离线模式不自动代答、不播语音、进入人工待办；旧版 automatic 记录兼容读取且不计入待办', async () => {
  const setup = await fixture();
  try {
    await setup.runtime.stop();
    await writeFile(
      join(setup.directory, 'presence.json'),
      JSON.stringify({
        settings: { mode: 'offline', paused: false, speechEnabled: true, sourceHostId: null },
        questions: [
          {
            id: 'legacy-auto-1',
            sessionId: 'agent-legacy',
            fingerprint: 'fp-legacy',
            source: 'native',
            title: '历史代答会话',
            at: new Date(0).toISOString(),
            state: 'resolved',
            reason: '离线：已自动选择明确推荐项',
            prompts: [prompt],
            answer: {
              source: 'automatic',
              answers: answer,
            },
          },
        ],
        notified: [],
      }),
    );
    const restarted = new PresenceRuntime(setup.directory, setup.port);
    await restarted.start();
    try {
      // 旧记录兼容解析不报错，且已 resolved 的旧代答不再计入待办
      const legacyLoaded = restarted.snapshot().questions.find(q => q.id === 'legacy-auto-1')!;
      assert.ok(legacyLoaded);
      assert.equal(legacyLoaded.answer?.source, 'automatic');
      assert.equal(isQuestionTodo(legacyLoaded), false);

      // 离线模式下新提问到达：不调 respond、不播语音、保持 pending 留在待办，原因为“离线：已通知总控，等待回答”
      setup.agents.push(agent());
      await restarted.refresh();
      assert.equal(setup.responses.length, 0);
      assert.equal(setup.speech.length, 0);
      const activeQ = restarted.snapshot().questions.find(q => q.state === 'pending')!;
      assert.ok(activeQ);
      assert.equal(activeQ.sessionId, 'agent-one');
      assert.equal(activeQ.state, 'pending');
      assert.equal(activeQ.reason, '离线：已通知总控，等待回答');
      assert.equal(isQuestionTodo(activeQ), true);
    } finally {
      await restarted.stop();
    }
  } finally { await setup.close(); }
});

test('网页点击提交仍保留，只有完整读取同一会话且问题消失才完成', async () => {
  const setup = await fixture();
  try {
    await setup.runtime.configure({ ...setup.runtime.snapshot().settings, mode: 'offline' });
    await setup.runtime.browserSync('browser-one', [webpage()], [], sessions, ['session_one']);
    const question = setup.runtime.snapshot().questions[0];
    assert.equal(question.state, 'pending');
    await setup.runtime.answer({ id: question.id, answers: answer });
    const dispatched = await setup.runtime.browserSync('browser-one', [webpage()], [], sessions, ['session_one']);
    assert.equal(dispatched.length, 1);
    await setup.runtime.browserSync('browser-one', [webpage()], [{ ...webpage(), status: 'submitted' }], sessions, ['session_one']);
    assert.equal(setup.runtime.snapshot().questions[0].state, 'submitted');
    await setup.runtime.browserSync('browser-one', [], [], []);
    assert.equal(setup.runtime.snapshot().questions[0].state, 'submitted');
    await setup.runtime.browserSync('browser-one', [], [], sessions, ['session_two']);
    assert.equal(setup.runtime.snapshot().questions[0].state, 'submitted');
    await setup.runtime.browserSync('browser-one', [], [], sessions, ['session_one']);
    assert.equal(setup.runtime.snapshot().questions[0].state, 'resolved');
    assert.equal(isQuestionTodo(setup.runtime.snapshot().questions[0]), false);
  } finally { await setup.close(); }
});

test('独立网页提问通过 enqueueExternal 接入升级通道，问题结束或转交原生提问时仅在状态转变时调用一次 closeExternal', async () => {
  const enqueued: Question[] = [];
  const closed: string[] = [];
  const setup = await fixture({
    enqueueExternal: question => { enqueued.push(structuredClone(question)); },
    closeExternal: id => { closed.push(id); },
  });
  try {
    await setup.runtime.browserSync('browser-one', [webpage()], [], sessions, ['session_one']);
    assert.equal(enqueued.length, 1);
    assert.match(enqueued[0]!.id, /^browser:/);
    assert.equal(enqueued[0]!.source, 'browser');
    assert.equal(closed.length, 0);

    // 同一网页提问持续存在且 fingerprint 不变时，后续同步不重复调用 enqueueExternal 或 closeExternal
    await setup.runtime.browserSync('browser-one', [webpage()], [], sessions, ['session_one']);
    assert.equal(enqueued.length, 1);
    assert.equal(closed.length, 0);

    // 同一网页提问被完整扫描确认消失后，触发一次 closeExternal；再次同步不再重复调用
    await setup.runtime.browserSync('browser-one', [], [], sessions, ['session_one']);
    assert.deepEqual(closed, [enqueued[0]!.id]);
    await setup.runtime.browserSync('browser-one', [], [], sessions, ['session_one']);
    assert.deepEqual(closed, [enqueued[0]!.id]);

    // 历史无 answer 字段的已结束记录仍不计入待办
    const legacy = { ...enqueued[0]!, state: 'resolved' as const };
    assert.equal(isQuestionTodo(QuestionSchema.parse(legacy)), false);
  } finally { await setup.close(); }
});

test('设备保存期间读到的旧离线状态在保存结束后失效', async () => {
  for (const saveFails of [false, true]) {
    const current = await fixture();
    let finishSave!: () => void;
    let finishObserve!: (value: Awaited<ReturnType<PresencePort['observe']>>) => void;
    let observationStarted!: () => void;
    const saving = new Promise<void>(resolve => { finishSave = resolve; });
    const observing = new Promise<Awaited<ReturnType<PresencePort['observe']>>>(resolve => { finishObserve = resolve; });
    const started = new Promise<void>(resolve => { observationStarted = resolve; });
    try {
      const snapshot = await current.runtime.snapshot();
      await current.runtime.configure({ ...snapshot.settings, mode: 'auto', paused: false });
      await current.runtime.refresh();
      current.agents.push(agent());
      let observeCount = 0;
      current.port.observe = async () => {
        if (++observeCount === 1) { observationStarted(); return observing; }
        return { mode: 'unknown', observedAt: null, reason: '等待新设备', source: 'bluetooth' };
      };
      const change = current.runtime.changeBluetoothTarget(null, (left, right) => left === right, async () => {
        await saving;
        if (saveFails) throw new Error('保存结果未知');
        return 'saved';
      });
      const result = change.then(value => value, error => error.message);
      const scan = current.runtime.refresh();
      await started;
      finishSave();
      await new Promise(resolve => setImmediate(resolve));
      finishObserve({ mode: 'offline', observedAt: new Date().toISOString(), reason: '旧设备离线', source: 'bluetooth' });
      await scan;
      assert.equal(await result, saveFails ? '保存结果未知' : 'saved');
      assert.equal(current.responses.length, 0);
      current.port.observe = async () => ({ mode: 'unknown', observedAt: null, reason: '等待新设备', source: 'bluetooth' });
      await current.runtime.refresh();
      assert.equal(current.responses.length, 0);
      await assert.rejects(current.runtime.changeBluetoothTarget('other-host', (left, right) => left === right, async () => 'unused'), /来源主机/);
    } finally { await current.close(); }
  }
});

async function fixture(overrides: Partial<PresencePort> = {}, clock = Date.now) {
  const directory = await mkdtemp(join(tmpdir(), 'presence-test-'));
  const agents: QuestionAgent[] = [];
  const responses: unknown[] = [];
  const speech: string[] = [];
  const cancels: Array<[string | null, string]> = [];
  const ledger = new WebRequestLedger(clock);
  const port: PresencePort = {
    list: async () => structuredClone(agents), refresh: async id => structuredClone(agents.find(item => item.id === id) ?? null),
    respond: async (...args) => { responses.push(args); }, observe: async () => ({ mode: 'unknown', observedAt: null, reason: '未发现手机', source: 'unavailable' }),
    speak: async (_host, id) => { speech.push(id); return { played: true, engine: 'neural' }; }, cancelSpeech: async (host, id) => { cancels.push([host, id]); }, hosts: async () => [], ...overrides,
  };
  const runtime = new PresenceRuntime(directory, port, clock, ledger);
  await runtime.start();
  return { runtime, directory, agents, responses, speech, cancels, port, ledger, close: async () => { await runtime.stop(); await rm(directory, { recursive: true, force: true }); } };
}

test('原生问答只接受合法问题，保留提供方的答案映射并支持自由文本与结构化格式', () => {
  assert.deepEqual(nativePrompts(request()), [{ ...prompt, allowOther: true }]);
  assert.deepEqual(nativePrompts({ ...request(), name: 'request_user_input', provider: 'codex' }), [prompt]);
  for (const questions of [[null], [{ ...prompt, options: [null] }], [], [prompt, prompt]]) assert.equal(nativePrompts({ ...request(), input: { questions } }), null);
  assert.equal(nativePrompts({ ...request(), kind: 'tool' }), null);
  assert.deepEqual(nativeResponse(request(), answer), { behavior: 'allow', updatedInput: { answers: { [prompt.question]: prompt.options[0].label } } });
  assert.deepEqual(
    nativeResponse(request(), { [prompt.question]: [] }, { [prompt.question]: '  自定义说明  ' }),
    { behavior: 'allow', updatedInput: { answers: { [prompt.question]: '自定义说明' } } },
  );
  const multiRequest: AgentPermissionRequest = { ...request(), input: { questions: [{ ...prompt, multiSelect: true }] } };
  assert.deepEqual(
    nativeResponse(multiRequest, { [prompt.question]: [prompt.options[0].label, prompt.options[1].label] }, { [prompt.question]: '补充其他' }),
    { behavior: 'allow', updatedInput: { answers: { [prompt.question]: `${prompt.options[0].label}, ${prompt.options[1].label}, 补充其他` } } },
  );
  const cloudMulti: AgentPermissionRequest = { ...multiRequest, provider: 'cloud-session' };
  const cloudResponse = nativeResponse(cloudMulti, { [prompt.question]: [prompt.options[0].label] }, { [prompt.question]: '  云端其他  ' });
  assert.deepEqual(cloudResponse, {
    behavior: 'allow',
    updatedInput: {
      answers: { [prompt.question]: [prompt.options[0].label] },
      otherAnswers: { [prompt.question]: '云端其他' },
    },
  });
  // Verify Paseo protocol and provider schemas preserve extra fields in updatedInput intact
  assert.deepEqual(AgentPermissionResponseSchema.parse(cloudResponse), cloudResponse);
  assert.deepEqual(
    ProviderInputSchema.parse({ type: 'session.permission', sessionId: 's1', permissionId: 'p1', response: cloudResponse }),
    { type: 'session.permission', sessionId: 's1', permissionId: 'p1', response: cloudResponse },
  );
  assert.throws(() => validateAnswers([prompt], { [prompt.question]: [] }, { [prompt.question]: '不支持其他' }), /选项已变化/);
  assert.throws(() => validateAnswers([{ ...prompt, allowOther: true }], { [prompt.question]: [prompt.options[0].label] }, { [prompt.question]: '单选互斥' }), /选项已变化/);
  assert.deepEqual(nativeResponse({ ...request(), name: 'request_user_input', provider: 'codex' }, answer), { behavior: 'allow', updatedInput: { answers: { [prompt.header]: prompt.options[0].label } } });
  const extractedAsk = extractQuestionPrompts(request());
  assert.equal(extractedAsk.length, 1);
  assert.deepEqual(toEscalationPrompts(extractedAsk, { requestName: 'AskUserQuestion', answerVia: 'paseo-permission' }), [{ ...prompt, allowOther: true, answerKey: prompt.question }]);
  const extractedCodex = extractQuestionPrompts({
    name: 'request_user_input_async',
    input: { questions: [{ id: '0', header: 'Question 1', question: prompt.question, options: prompt.options, isOther: true }] },
  });
  assert.equal(extractedCodex.length, 1);
  assert.equal(toEscalationPrompts(extractedCodex, { requestName: 'request_user_input_async', answerVia: 'paseo-permission' })[0]?.answerKey, 'Question 1');
});

const cleanupPrompts = [
  { ...prompt, question: '需求已完成，开发沙箱存有测试目录、云端测试日志和验收证据，怎么清理？', options: [{ label: '备份证据后释放（推荐）', description: '先拷贝证据，确认备份后再归档释放。', recommended: true }, { label: '先保留', description: '', recommended: false }] },
  { ...prompt, question: '工作树里面如果还有未提交或未推送的改动，怎么处理？', options: [{ label: '逐个审查后决定（推荐）', description: '先列出内容：运行数据、生成物直接丢弃；手写内容再问。', recommended: true }, { label: '全部保留', description: '', recommended: false }] },
];

test('备份后释放、先审查再丢弃、登录验证与资金操作均标为 ownerOnly，普通技术题不标 ownerOnly', () => {
  for (const question of cleanupPrompts) {
    assert.equal(classifyAudience([question]).ownerOnly, true);
    assert.equal(classifyAudience([question]).category, 'destructive_cleanup');
  }
  assert.equal(classifyAudience([prompt, ...cleanupPrompts]).ownerOnly, true);
  for (const question of ['Delete the sandbox after backing up evidence?', 'Remove the worktree and discard uncommitted changes?', '删除数据库备份？', '清空云端测试日志？', 'Run git reset --hard?', '登录账号并输入验证码？', 'Grant admin access?', '支付续费并充值？', 'Transfer funds now?', '请关闭安全验证']) {
    assert.notEqual(ownerOnlyReason([{ ...prompt, question }]), null, question);
  }
  for (const question of ['先验证哪个模块？', '修复内存释放逻辑后运行测试？', '先重录并遮挡店铺名？']) {
    assert.equal(ownerOnlyReason([{ ...prompt, question }]), null, question);
  }
});

test('离线模式下原生与网页资源清理保留待办，用户仍可显式回答', async () => {
  const setup = await fixture();
  try {
    const native = { ...request(), input: { questions: cleanupPrompts } };
    setup.agents.push({ ...agent(), pendingPermissions: [native] });
    await setup.runtime.configure({ ...setup.runtime.snapshot().settings, mode: 'offline' });
    const decisions = await setup.runtime.browserSync('browser-one', [{ ...webpage(), prompts: cleanupPrompts }], [], sessions, ['session_one']);
    await setup.runtime.refresh();
    assert.deepEqual(decisions, []);
    assert.equal(setup.responses.length, 0);
    const questions = setup.runtime.snapshot().questions;
    assert.equal(questions.length, 2);
    for (const question of questions) {
      assert.equal(question.state, 'pending');
      assert.equal(question.answer, undefined);
      assert.match(question.reason ?? '', /资源清理.*人工确认/);
      assert.equal(isQuestionTodo(question), true);
    }
    const manual = questions.find(question => question.source === 'native')!;
    await setup.runtime.answer({ id: manual.id, answers: Object.fromEntries(cleanupPrompts.map(question => [question.question, [question.options[1].label]])) });
    assert.equal(setup.responses.length, 1);
    assert.equal(setup.runtime.snapshot().questions.find(question => question.id === manual.id)?.answer?.source, 'user');
  } finally { await setup.close(); }
});

test('异步原生提问在离线模式不自动代答，人工回答时按宿主标题回传多题答案且逗号标签保持完整', async () => {
  const setup = await fixture();
  const questions = [
    { id: '0', header: 'Question 1', question: '先验证哪个模块？', options: [{ label: '当前模块（推荐）' }, { label: '所有模块' }], isOther: true },
    { id: '1', header: 'Question 2', question: '验证后做什么？', options: [{ label: '记录结果, 等待审核（推荐）' }, { label: '继续修改' }], isOther: true },
  ];
  try {
    setup.agents.push({ ...agent(), pendingPermissions: [{ ...request(), provider: 'codex', name: 'request_user_input_async', input: { questions } }] });
    await setup.runtime.configure({ ...setup.runtime.snapshot().settings, mode: 'offline' });
    await setup.runtime.refresh();
    assert.equal(setup.responses.length, 0);
    let question = setup.runtime.snapshot().questions[0];
    assert.equal(question.state, 'pending');
    assert.equal(question.prompts[0].multiSelect, false);
    assert.equal(question.prompts[0].options[0].description, '');
    await setup.runtime.answer({
      id: question.id,
      answers: {
        '先验证哪个模块？': ['当前模块（推荐）'],
        '验证后做什么？': ['记录结果, 等待审核（推荐）'],
      },
    });
    assert.deepEqual(setup.responses, [['agent-one', 'request-one', { behavior: 'allow', updatedInput: { answers: { 'Question 1': '当前模块（推荐）', 'Question 2': '记录结果, 等待审核（推荐）' } } }]]);
    question = setup.runtime.snapshot().questions[0];
    assert.equal(question.state, 'resolved');
    assert.equal(isQuestionTodo(question), false);
  } finally { await setup.close(); }
});

test('异步提问没有推荐项时留人工，人工完成后移出待办', async () => {
  const setup = await fixture();
  const questions = [{ id: '0', header: 'Question 1', question: '先验证哪个模块？', options: [{ label: '当前模块' }, { label: '所有模块' }], isOther: true }];
  try {
    setup.agents.push({ ...agent(), pendingPermissions: [{ ...request(), provider: 'codex', name: 'request_user_input_async', input: { questions } }] });
    await setup.runtime.configure({ ...setup.runtime.snapshot().settings, mode: 'offline' });
    await setup.runtime.refresh();
    const question = setup.runtime.snapshot().questions[0];
    assert.equal(question.state, 'pending');
    assert.equal(isQuestionTodo(question), true);
    assert.equal(setup.responses.length, 0);
    await setup.runtime.answer({ id: question.id, answers: { '先验证哪个模块？': ['所有模块'] } });
    assert.deepEqual(setup.responses, [['agent-one', 'request-one', { behavior: 'allow', updatedInput: { answers: { 'Question 1': '所有模块' } } }]]);
    assert.equal(isQuestionTodo(setup.runtime.snapshot().questions[0]), false);
  } finally { await setup.close(); }
});

test('在线只提醒一次，语音播放不会阻塞网页同步', async () => {
  let finishSpeech!: () => void;
  let speeches = 0;
  const playback = new Promise<void>(resolve => { finishSpeech = resolve; });
  const setup = await fixture({ speak: async () => { speeches++; await playback; return { played: true }; } });
  try {
    await setup.runtime.configure({ ...setup.runtime.snapshot().settings, mode: 'online' });
    const decisions = await setup.runtime.browserSync('browser-one', [webpage()], [], sessions);
    assert.deepEqual(decisions, []);
    assert.equal(speeches, 1);
    await setup.runtime.browserSync('browser-one', [webpage()], [], sessions);
    assert.equal(speeches, 1);
    assert.equal(setup.responses.length, 0);
    assert.equal(setup.runtime.snapshot().questions[0].state, 'pending');
  } finally { finishSpeech(); await setup.close(); }
});

test('原生提问播报工作区名称，没有工作区名称时退回会话名称', async () => {
  const texts: string[] = []; let now = Date.now();
  const setup = await fixture({ speak: async (_host, _id, text) => { texts.push(text); return { played: true }; } }, () => now);
  try {
    await setup.runtime.configure({ ...setup.runtime.snapshot().settings, mode: 'online' });
    setup.agents.push({ ...agent(), title: '会话甲', workspaceName: '【需求名】工作区' });
    await setup.runtime.refresh(); await setup.runtime.refresh();
    await eventually(() => texts.length === 1);
    now += 24 * 60 * 60 * 1000;
    setup.agents.splice(0, 1, { ...agent(), id: 'agent-2', title: '会话乙', workspaceName: null });
    await setup.runtime.refresh(); await setup.runtime.refresh();
    await eventually(() => texts.length === 2);
    assert.deepEqual(texts, ['注意，【需求名】工作区，有一个问题等待你确认。', '注意，会话乙，有一个问题等待你确认。']);
  } finally { await setup.close(); }
});

test('语音失败提示在刷新后保留，下次成功播放后清除', async () => {
  let unavailable = true;
  let attempts = 0;
  let now = Date.now();
  const setup = await fixture({ speak: async () => { attempts++; if (unavailable) throw new Error('来源主机离线'); return { played: true }; } }, () => now);
  try {
    await setup.runtime.configure({ ...setup.runtime.snapshot().settings, mode: 'online' });
    await setup.runtime.browserSync('browser-one', [webpage()], [], sessions);
    await setup.runtime.refresh();
    assert.match(setup.runtime.snapshot().error ?? '', /未收到语音播放回执/);
    assert.equal(attempts, 1);
    unavailable = false;
    await setup.runtime.browserSync('browser-one', [webpage()], [], sessions);
    assert.equal(attempts, 1);
    now += 180_001;
    await setup.runtime.browserSync('browser-one', [webpage()], [], sessions);
    await setup.runtime.refresh();
    assert.equal(setup.runtime.snapshot().error, null);
    assert.equal(attempts, 2);
  } finally { await setup.close(); }
});

async function eventually(check: () => boolean) {
  for (let attempt = 0; attempt < 200 && !check(); attempt++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(check());
}

test('关闭语音或问题结束时取消当前语音，取消回执不计失败冷却', async () => {
  const spoken: string[] = [];
  const cancels: Array<[string | null, string]> = [];
  let finish: ((value: SpeechResult) => void) | undefined;
  const setup = await fixture({
    speak: async (_host, id) => { spoken.push(id); return new Promise<SpeechResult>(resolve => { finish = resolve; }); },
    cancelSpeech: async (host, id) => { cancels.push([host, id]); finish?.({ played: false, cancelled: true, detail: '语音播放已取消' }); },
  }, () => 1_000_000);
  try {
    await setup.runtime.configure({ ...setup.runtime.snapshot().settings, mode: 'online' });
    await setup.runtime.browserSync('browser-one', [webpage()], [], sessions);
    const id = setup.runtime.snapshot().questions[0].id;
    assert.deepEqual(spoken, [id]);
    await setup.runtime.configureLocalSpeech(false);
    await eventually(() => setup.runtime.snapshot().speech?.length === 1);
    assert.deepEqual(cancels, [[null, id]]);
    assert.equal(setup.runtime.snapshot().speech?.[0]?.cancelled, true);
    assert.equal(setup.runtime.snapshot().error, null);
    await setup.runtime.configureLocalSpeech(true);
    await eventually(() => spoken.length === 2);
    await setup.runtime.browserSync('browser-one', [], [], sessions, ['session_one']);
    await eventually(() => setup.runtime.snapshot().speech?.length === 2);
    assert.deepEqual(cancels, [[null, id], [null, id]]);
    assert.equal(setup.runtime.snapshot().error, null);
  } finally { finish?.({ played: false, cancelled: true }); await setup.close(); }
});

test('切换来源主机后，旧主机的失败回执只记历史，不影响新主机提醒', async () => {
  const calls: Array<string | null> = [];
  const pending: Array<(value: SpeechResult) => void> = [];
  const setup = await fixture({
    speak: async host => { calls.push(host); return new Promise<SpeechResult>(resolve => { pending.push(resolve); }); },
    cancelSpeech: async () => {},
  }, () => 1_000_000);
  try {
    await setup.runtime.configure({ ...setup.runtime.snapshot().settings, mode: 'online', sourceHostId: 'old-host' });
    await setup.runtime.browserSync('browser-one', [webpage()], [], sessions);
    await setup.runtime.configure({ ...setup.runtime.snapshot().settings, sourceHostId: 'new-host' });
    pending[0]({ played: false, detail: '旧主机播放失败', retryAt: 9_000_000 });
    await eventually(() => setup.runtime.snapshot().speech?.length === 1);
    assert.equal(setup.runtime.snapshot().error, null);
    await setup.runtime.browserSync('browser-one', [webpage()], [], sessions);
    await eventually(() => calls.length === 2);
    assert.deepEqual(calls, ['old-host', 'new-host']);
  } finally { for (const resolve of pending) resolve({ played: false, cancelled: true }); await setup.close(); }
});

test('未知蓝牙状态与离线状态均保留人工待办，不自动代答', async () => {
  const setup = await fixture();
  try {
    setup.agents.push(agent());
    await setup.runtime.refresh();
    assert.equal(setup.responses.length, 0);
    await setup.runtime.configure({ ...setup.runtime.snapshot().settings, mode: 'offline' });
    await setup.runtime.refresh();
    assert.equal(setup.responses.length, 0);
    assert.equal(setup.runtime.snapshot().questions[0].state, 'pending');
    assert.equal(setup.runtime.snapshot().questions[0].reason, '离线：已通知总控，等待回答');
  } finally { await setup.close(); }
});

test('过期蓝牙状态按没识别到处理：判离线，不能触发回答', async () => {
  const setup = await fixture({ observe: async () => ({ mode: 'online', observedAt: new Date(Date.now() - 121_000).toISOString(), reason: '旧状态', source: 'bluetooth' }) });
  try { setup.agents.push(agent()); await setup.runtime.refresh(); assert.equal(setup.runtime.snapshot().observation.mode, 'offline'); assert.equal(setup.responses.length, 0); }
  finally { await setup.close(); }
});

test('网页人工答案等待同步时不提前消耗五秒有效期', async () => {
  const setup = await fixture();
  const originalNow = Date.now;
  try {
    await setup.runtime.browserSync('browser-one', [webpage()], [], sessions);
    const question = setup.runtime.snapshot().questions[0];
    await setup.runtime.answer({ id: question.id, answers: answer });
    assert.equal(setup.runtime.snapshot().questions[0].state, 'pending');
    await assert.rejects(setup.runtime.answer({ id: question.id, answers: answer }), /排队/);
    Date.now = () => originalNow() + 20_000;
    const decisions = await setup.runtime.browserSync('browser-one', [webpage()], [], sessions);
    assert.equal(decisions.length, 1);
    assert.ok(decisions[0].expiresAt > Date.now());
    assert.equal(setup.runtime.snapshot().questions[0].state, 'submitted');
    assert.deepEqual(await setup.runtime.browserSync('browser-one', [webpage()], [], sessions), []);
    await setup.runtime.browserSync('browser-one', [], [{ ...webpage(), status: 'submitted' }], sessions, ['session_one']);
    assert.equal(setup.runtime.snapshot().questions[0].state, 'resolved');
  } finally { Date.now = originalNow; await setup.close(); }
});

test('暂停取消网页排队回答，相同问题编号不会跨会话混淆', async () => {
  const setup = await fixture();
  try {
    await setup.runtime.browserSync('browser-one', [webpage(), webpage('session_two')], [], sessions);
    const questions = setup.runtime.snapshot().questions;
    assert.equal(questions.length, 2);
    assert.notEqual(questions[0].id, questions[1].id);
    await setup.runtime.answer({ id: questions[0].id, answers: answer });
    await setup.runtime.configure({ ...setup.runtime.snapshot().settings, paused: true });
    assert.deepEqual(await setup.runtime.browserSync('browser-one', [webpage(), webpage('session_two')], [], sessions), []);
  } finally { await setup.close(); }
});

test('原生回执失败标记未知，重启后不会重试', async () => {
  let submissions = 0;
  const setup = await fixture({ respond: async () => { submissions++; throw new Error('timeout'); } });
  try {
    setup.agents.push(agent());
    await setup.runtime.refresh();
    const q = setup.runtime.snapshot().questions[0];
    await setup.runtime.answer({ id: q.id, answers: answer });
    assert.equal(setup.runtime.snapshot().questions[0].state, 'unknown');
    await setup.runtime.stop();
    const restarted = new PresenceRuntime(setup.directory, setup.port);
    try { await restarted.start(); assert.equal(submissions, 1); assert.equal(restarted.snapshot().questions[0].state, 'unknown'); }
    finally { await restarted.stop(); }
  } finally { await setup.close(); }
});

test('重启时未确认的网页提交变为未知', async () => {
  const setup = await fixture();
  try {
    await setup.runtime.browserSync('browser-one', [webpage()], [], sessions);
    const q = setup.runtime.snapshot().questions[0];
    await setup.runtime.answer({ id: q.id, answers: answer });
    assert.equal((await setup.runtime.browserSync('browser-one', [webpage()], [], sessions)).length, 1);
    await setup.runtime.stop();
    const restarted = new PresenceRuntime(setup.directory, setup.port);
    try { await restarted.start(); assert.equal(restarted.snapshot().questions[0].state, 'unknown'); assert.deepEqual(await restarted.browserSync('browser-one', [webpage()], [], sessions), []); }
    finally { await restarted.stop(); }
  } finally { await setup.close(); }
});

test('原生发送前再次核对请求，变化后不批准', async () => {
  const setup = await fixture();
  let reads = 0;
  setup.port.refresh = async () => { const current = agent(); if (++reads === 1) current.pendingPermissions[0].input = { questions: [{ ...prompt, question: '修改后的问题' }] }; return current; };
  try {
    setup.agents.push(agent());
    await setup.runtime.refresh();
    const q = setup.runtime.snapshot().questions[0];
    await assert.rejects(setup.runtime.answer({ id: q.id, answers: answer }), /原会话的问题已经变化/);
    assert.equal(setup.responses.length, 0);
  }
  finally { await setup.close(); }
});

test('丢失的网页问题清理待发答案', async () => {
  const setup = await fixture();
  try {
    await setup.runtime.browserSync('browser-one', [webpage()], [], sessions);
    await setup.runtime.answer({ id: setup.runtime.snapshot().questions[0].id, answers: answer });
    await setup.runtime.browserSync('browser-one', [], [], sessions, ['session_one']);
    assert.deepEqual(await setup.runtime.browserSync('browser-one', [webpage()], [], sessions), []);
    const stored = JSON.parse(await readFile(join(setup.directory, 'presence.json'), 'utf8'));
    assert.equal(stored.questions[0].state, 'resolved');
  } finally { await setup.close(); }
});

test('并发网页同步只下发一次答案，停止后不再同步', async () => {
  const setup = await fixture();
  try {
    await setup.runtime.browserSync('browser-one', [webpage()], [], sessions);
    await setup.runtime.answer({ id: setup.runtime.snapshot().questions[0].id, answers: answer });
    const responses = await Promise.all([setup.runtime.browserSync('browser-one', [webpage()], [], sessions), setup.runtime.browserSync('browser-one', [webpage()], [], sessions)]);
    assert.equal(responses.flat().length, 1);
    await setup.runtime.stop();
    assert.deepEqual(await setup.runtime.browserSync('browser-one', [webpage('session_two')], [], sessions), []);
    assert.equal(setup.runtime.snapshot().questions.length, 1);
  } finally { await setup.close(); }
});

test('云端提问在线时提醒、离线时不自动代答、仅限本人题目显示原因，人工答复后保持已提交并在云端关闭后结束', async () => {
  const setup = await fixture();
  try {
    const cloudRequest: AgentPermissionRequest = {
      ...request(),
      id: 'toolu_cloud_1',
      provider: 'cloud-session',
      metadata: { cloudSessionManual: true, webSessionId: 'session_one', toolUseId: 'toolu_cloud_1' },
    };
    setup.agents.push({ ...agent(), provider: 'cloud-session', labels: { 'cloud-session.id': 'cse_one' }, pendingPermissions: [cloudRequest] });
    await setup.runtime.configure({ ...setup.runtime.snapshot().settings, mode: 'online' });
    await setup.runtime.refresh();
    await eventually(() => setup.speech.length === 1);
    let question = setup.runtime.snapshot().questions[0];
    assert.equal(question.state, 'pending');
    assert.equal(question.reason, '在线：等待用户回答');
    assert.equal(setup.speech.length, 1);
    assert.equal(setup.responses.length, 0);

    // 切到离线：不自动代答，保持 pending
    await setup.runtime.configure({ ...setup.runtime.snapshot().settings, mode: 'offline' });
    await setup.runtime.refresh();
    question = setup.runtime.snapshot().questions[0];
    assert.equal(question.state, 'pending');
    assert.equal(question.reason, '离线：已通知总控，等待回答');
    assert.equal(setup.responses.length, 0);

    // 人工回答提交给云端会话
    await setup.runtime.answer({ id: question.id, answers: answer });
    question = setup.runtime.snapshot().questions[0];
    assert.equal(question.state, 'submitted');
    assert.equal(question.reason, '已交给浏览器执行，等待云端确认');
    assert.equal(question.answer?.source, 'user');
    assert.deepEqual(setup.responses, [[
      'agent-one',
      'toolu_cloud_1',
      { behavior: 'allow', updatedInput: { answers: answer } },
    ]]);
    const userSummary = summarizeWebAnswer({ kind: 'question', answers: answer });
    assert.equal(setup.ledger.lookup({ webSessionId: 'session_one', toolUseId: 'toolu_cloud_1', digest: userSummary.digest }), 'user');

    setup.agents[0].pendingPermissions = [];
    await setup.runtime.refresh();
    question = setup.runtime.snapshot().questions[0];
    assert.equal(question.state, 'resolved');
    assert.equal(question.reason, '云端已记录结果');
    assert.equal(isQuestionTodo(question), false);

    // 最终验收题目显示 ownerOnly 原因，带“其他”文本的人工回答正常提交并记为 user
    const sensitivePrompt = { ...prompt, question: '验收方式如何选择？' };
    const sensitiveRequest: AgentPermissionRequest = {
      ...cloudRequest,
      id: 'toolu_cloud_2',
      input: { questions: [sensitivePrompt] },
      metadata: { cloudSessionManual: true, webSessionId: 'session_one', toolUseId: 'toolu_cloud_2' },
    };
    setup.agents[0].pendingPermissions = [sensitiveRequest];
    await setup.runtime.refresh();
    const pendingSensitive = setup.runtime.snapshot().questions.find(item => item.state === 'pending')!;
    assert.ok(pendingSensitive);
    assert.match(pendingSensitive.reason, /最终验收/);
    assert.equal(setup.responses.length, 1);

    await setup.runtime.answer({
      id: pendingSensitive.id,
      answers: { [sensitivePrompt.question]: [] },
      otherAnswers: { [sensitivePrompt.question]: '先人工复核后再验收' },
    });
    const manualSubmitted = setup.runtime.snapshot().questions.find(item => item.id === pendingSensitive.id)!;
    assert.equal(manualSubmitted.state, 'submitted');
    assert.equal(manualSubmitted.reason, '已交给浏览器执行，等待云端确认');
    assert.equal(manualSubmitted.answer?.source, 'user');
    assert.deepEqual(manualSubmitted.answer?.otherAnswers, { [sensitivePrompt.question]: '先人工复核后再验收' });
    const manualSummary = summarizeWebAnswer({
      kind: 'question',
      answers: { [sensitivePrompt.question]: [] },
      otherAnswers: { [sensitivePrompt.question]: '先人工复核后再验收' },
    });
    assert.equal(setup.ledger.lookup({ webSessionId: 'session_one', toolUseId: 'toolu_cloud_2', digest: manualSummary.digest }), 'user');
  } finally { await setup.close(); }
});

test('云端会话网页提问在同步前不自动作答，有对应云端提问时设 delegatedTo 并隐藏，delegateBrowserAnswer 受暂停、模式切换和停止约束', async () => {
  const setup = await fixture();
  try {
    setup.agents.push({ id: 'cloud-agent', title: '云端会话', provider: 'cloud-session', labels: { 'cloud-session.id': 'cse_one' }, pendingPermissions: [] });
    await setup.runtime.configure({ ...setup.runtime.snapshot().settings, mode: 'offline' });
    await setup.runtime.refresh();

    // Before cloud hook notifies Paseo: browser question belongs to cloud session -> never auto-answered in offline mode
    const beforeHookDecisions = await setup.runtime.browserSync('browser-one', [webpage('one')], [], [{ sessionId: 'one', title: '网页开发', url: 'https://claude.ai/code/session_one' }], ['one']);
    assert.deepEqual(beforeHookDecisions, []);
    let browserQ = setup.runtime.snapshot().questions.find(item => item.source === 'browser')!;
    assert.equal(browserQ.state, 'pending');
    assert.equal(browserQ.reason, '云端会话提问，等待同步到 Paseo；只接受人工回答');
    assert.equal(browserQ.delegatedTo, undefined);
    assert.equal(isQuestionTodo(browserQ), true);

    // Cloud hook notifies Paseo with matching question -> browser question gets delegatedTo and is hidden from todo list
    const cloudRequest: AgentPermissionRequest = {
      ...request(),
      id: 'toolu_1',
      provider: 'cloud-session',
      metadata: { cloudSessionManual: true, webSessionId: 'session_one', toolUseId: 'toolu_1' },
    };
    setup.agents[0].pendingPermissions = [cloudRequest];
    await setup.runtime.configure({ ...setup.runtime.snapshot().settings, mode: 'online', speechEnabled: false });
    await setup.runtime.refresh();
    browserQ = setup.runtime.snapshot().questions.find(item => item.source === 'browser')!;
    const nativeQ = setup.runtime.snapshot().questions.find(item => item.source === 'native')!;
    assert.equal(browserQ.delegatedTo, nativeQ.id);
    assert.equal(isQuestionTodo(browserQ), false);
    assert.equal(isQuestionTodo(nativeQ), true);

    // Check browserCandidates, delegateBrowserAnswer, and browserState constraints
    const candidates = setup.runtime.browserCandidates('browser-one', 'one');
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0]!.id, browserQ.id);
    assert.equal(candidates[0]!.observed, true);

    // Paused -> manual delegation and manual answer still work
    await setup.runtime.configure({ ...setup.runtime.snapshot().settings, paused: true });
    assert.equal(setup.runtime.delegateBrowserAnswer(browserQ.id, answer, undefined), true);
    setup.runtime.cancelBrowserDecision(browserQ.id);

    // Paused -> manual answer via runtime.answer is queued and dispatched on next browserSync
    const standaloneWeb = webpage('two');
    await setup.runtime.browserSync('browser-two', [standaloneWeb], [], [{ sessionId: 'two', title: '独立网页', url: 'https://claude.ai/code/session_two' }], ['two']);
    const standaloneBrowserQ = setup.runtime.snapshot().questions.find(item => item.source === 'browser' && item.sessionId === 'two')!;
    await setup.runtime.answer({ id: standaloneBrowserQ.id, answers: answer });
    const pausedManualDispatched = await setup.runtime.browserSync('browser-two', [standaloneWeb], [], [{ sessionId: 'two', title: '独立网页', url: 'https://claude.ai/code/session_two' }], ['two']);
    assert.equal(pausedManualDispatched.length, 1);
    assert.equal(pausedManualDispatched[0]!.id, standaloneWeb.id);
    assert.equal(pausedManualDispatched[0]!.source, 'manual');
    assert.deepEqual(pausedManualDispatched[0]!.answers, answer);

    await setup.runtime.configure({ ...setup.runtime.snapshot().settings, paused: false });

    // Mode change after delegation cancels queued decision
    assert.equal(setup.runtime.delegateBrowserAnswer(browserQ.id, answer, undefined), true);
    assert.equal(setup.runtime.browserState(browserQ.id)?.queued, true);
    await setup.runtime.configure({ ...setup.runtime.snapshot().settings, mode: 'offline' });
    assert.equal(setup.runtime.browserState(browserQ.id)?.queued, false);

    // Normal delegation dispatches decision with source and otherAnswers even in online mode
    await setup.runtime.configure({ ...setup.runtime.snapshot().settings, mode: 'online', speechEnabled: false });
    assert.equal(
      setup.runtime.delegateBrowserAnswer(browserQ.id, { [prompt.question]: [] }, { [prompt.question]: '转交其他' }),
      true,
    );
    const dispatched = await setup.runtime.browserSync('browser-one', [webpage('one')], [], [{ sessionId: 'one', title: '网页开发', url: 'https://claude.ai/code/session_one' }], ['one']);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0]!.source, 'manual');
    assert.deepEqual(dispatched[0]!.answers, { [prompt.question]: [] });
    assert.deepEqual(dispatched[0]!.otherAnswers, { [prompt.question]: '转交其他' });
    assert.equal(setup.runtime.browserState(browserQ.id)?.state, 'submitted');

    // Receipt updates browserSubmittedAt
    await setup.runtime.browserSync('browser-one', [], [{ ...webpage('one'), status: 'submitted' }], [{ sessionId: 'one', title: '网页开发', url: 'https://claude.ai/code/session_one' }], ['one']);
    assert.ok(setup.runtime.browserState(browserQ.id)?.browserSubmittedAt);

    // Stop prevents delegation
    await setup.runtime.stop();
    assert.equal(setup.runtime.delegateBrowserAnswer(browserQ.id, answer, undefined), false);
  } finally { await setup.close(); }
});

test('1737-speech-local 默认值兼容：旧 presence.json 正常读取，来源主机默认开启本机播放，其他主机默认关闭且保持仅向来源主机播报', async () => {
  const { writeFile } = await import('node:fs/promises');
  // 1. 来源主机是本机（MacBook: selfId = srv_macbook，sourceHostId = null 或 srv_macbook）
  const macbookDir = await mkdtemp(join(tmpdir(), 'presence-macbook-'));
  try {
    await writeFile(
      join(macbookDir, 'presence.json'),
      JSON.stringify({
        settings: { mode: 'online', paused: false, speechEnabled: true, sourceHostId: 'srv_macbook' },
        questions: [],
        notified: [],
      }),
    );
    const spokenOnMacbook: Array<string | null> = [];
    const macbookPort: PresencePort = {
      list: async () => [agent()],
      refresh: async () => agent(),
      respond: async () => {},
      observe: async () => ({ mode: 'online', observedAt: new Date().toISOString(), reason: '蓝牙在线', source: 'bluetooth' }),
      speak: async hostId => { spokenOnMacbook.push(hostId); return { played: true, engine: 'neural' }; },
      cancelSpeech: async () => {},
      hosts: async () => [
        { id: 'srv_macbook', name: 'MacBook', online: true },
        { id: 'srv_mini', name: 'Mac Mini', online: true },
      ],
      selfId: () => 'srv_macbook',
      remoteSpeechEnabled: async hostId => hostId === 'srv_macbook',
    };
    const macbook = new PresenceRuntime(macbookDir, macbookPort);
    await macbook.start();
    try {
      assert.equal(macbook.localSpeechEnabled(), true, '来源主机升级后默认“在这台电脑播放”为开');
      assert.equal(macbook.snapshot().localSpeechEnabled, true);
      assert.equal(macbook.snapshot().hostName, 'MacBook');
      await eventually(() => spokenOnMacbook.length === 1);
      assert.deepEqual(spokenOnMacbook, ['srv_macbook']);
    } finally {
      await macbook.stop();
    }
  } finally {
    await rm(macbookDir, { recursive: true, force: true });
  }

  // 2. 非来源主机（Mac Mini: selfId = srv_mini，sourceHostId = srv_macbook）
  const miniDir = await mkdtemp(join(tmpdir(), 'presence-mini-'));
  try {
    await writeFile(
      join(miniDir, 'presence.json'),
      JSON.stringify({
        settings: { mode: 'online', paused: false, speechEnabled: true, sourceHostId: 'srv_macbook' },
        questions: [],
        notified: [],
      }),
    );
    const spokenFromMini: Array<string | null> = [];
    const miniPort: PresencePort = {
      list: async () => [agent()],
      refresh: async () => agent(),
      respond: async () => {},
      observe: async () => ({ mode: 'online', observedAt: new Date().toISOString(), reason: '蓝牙在线', source: 'bluetooth' }),
      speak: async hostId => { spokenFromMini.push(hostId); return { played: true, engine: 'neural' }; },
      cancelSpeech: async () => {},
      hosts: async () => [
        { id: 'srv_mini', name: 'Mac Mini', online: true },
        { id: 'srv_macbook', name: 'MacBook', online: true },
      ],
      selfId: () => 'srv_mini',
      remoteSpeechEnabled: async hostId => hostId === 'srv_macbook',
    };
    const mini = new PresenceRuntime(miniDir, miniPort);
    await mini.start();
    try {
      assert.equal(mini.localSpeechEnabled(), false, '非来源主机升级后默认“在这台电脑播放”为关');
      assert.equal(mini.snapshot().localSpeechEnabled, false);
      assert.equal(mini.snapshot().hostName, 'Mac Mini');
      await eventually(() => spokenFromMini.length === 1);
      assert.deepEqual(spokenFromMini, ['srv_macbook'], 'Mac Mini 未手动开启时仍只在 MacBook 播放');
    } finally {
      await mini.stop();
    }
  } finally {
    await rm(miniDir, { recursive: true, force: true });
  }
});

test('1737-speech-local 本机开/关与跨主机目标集合：向所有开启主机各播一次、离线与超时主机跳过且不阻塞、切换即持久化', async () => {
  let now = 1_000_000;
  const dir = await mkdtemp(join(tmpdir(), 'presence-multi-target-'));
  const spoken: Array<[string | null, string]> = [];
  const queriedRemote: string[] = [];
  const questionsList: QuestionAgent[] = [];
  const port: PresencePort = {
    list: async () => structuredClone(questionsList),
    refresh: async id => structuredClone(questionsList.find(a => a.id === id) ?? null),
    respond: async () => {},
    observe: async () => ({ mode: 'online', observedAt: new Date().toISOString(), reason: '在线', source: 'bluetooth' }),
    speak: async (hostId, id) => { spoken.push([hostId, id]); return { played: true, engine: 'neural' }; },
    cancelSpeech: async () => {},
    hosts: async () => [
      { id: 'srv_mini', name: 'Mac Mini', online: true },
      { id: 'srv_macbook', name: 'MacBook', online: true },
      { id: 'srv_offline', name: '离线开发机', online: false },
      { id: 'srv_timeout', name: '超时主机', online: true },
      { id: 'srv_muted', name: '静音主机', online: true },
    ],
    selfId: () => 'srv_mini',
    remoteSpeechEnabled: async hostId => {
      queriedRemote.push(hostId);
      if (hostId === 'srv_offline') throw new Error('不应查询离线主机');
      if (hostId === 'srv_timeout') throw new Error('来源主机响应超时');
      return hostId === 'srv_macbook';
    },
  };
  const runtime = new PresenceRuntime(dir, port, () => now);
  await runtime.start();
  try {
    await runtime.configure({ mode: 'online', paused: false, speechEnabled: true, sourceHostId: 'srv_macbook' });
    assert.equal(runtime.snapshot().localSpeechEnabled, false);

    // 开启 Mac Mini 本机播放：立即保存，无需重载
    const afterEnable = await runtime.configureLocalSpeech(true);
    assert.equal(afterEnable.localSpeechEnabled, true);
    const savedDisk = JSON.parse(await readFile(join(dir, 'presence.json'), 'utf8'));
    assert.equal(savedDisk.localSpeechEnabled, true);

    // 新提问到达：本机（srv_mini）与远端开启主机（srv_macbook）各播一次，不因 hosts 含本机而重复播两次
    questionsList.push(agent());
    await runtime.refresh();
    await eventually(() => (runtime.snapshot().speech?.length ?? 0) === 2);
    assert.equal(queriedRemote.includes('srv_offline'), false, '离线主机应直接跳过不发 RPC');
    assert.deepEqual(
      spoken.map(([h]) => h),
      ['srv_mini', 'srv_macbook'],
      '应向本机和开启的远端主机各播一次，跳过离线/超时/关闭主机',
    );
    assert.deepEqual(
      runtime.snapshot().speech?.map(s => [s.hostId, s.played]),
      [['srv_mini', true], ['srv_macbook', true]],
    );

    // 关闭 Mac Mini 本机播放后，新提问只向 srv_macbook 播报
    const afterDisable = await runtime.configureLocalSpeech(false);
    assert.equal(afterDisable.localSpeechEnabled, false);
    now += 180_001;
    questionsList.push({ ...agent(), id: 'agent-two', pendingPermissions: [{ ...request(), id: 'request-two' }] });
    await runtime.refresh();
    await eventually(() => spoken.length === 3);
    assert.equal(spoken[2]![0], 'srv_macbook');
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('1737-speech-local 任一成功即 notified 且重启不误报错误；全部失败才记 speechError 并按冷却重试；关闭本机开关只取消本机在播语音', async () => {
  let now = 2_000_000;
  const dir = await mkdtemp(join(tmpdir(), 'presence-partial-ok-'));
  const questionsList: QuestionAgent[] = [agent()];
  let hostResults: Record<string, SpeechResult> = {
    srv_mini: { played: true, engine: 'neural' },
    srv_macbook: { played: false, detail: '远端声卡忙', retryAt: now + 5000 },
  };
  let speakCalls: string[] = [];
  const cancels: Array<[string | null, string]> = [];
  let holdMini: ((res: SpeechResult) => void) | null = null;
  let holdMacbook: ((res: SpeechResult) => void) | null = null;

  const port: PresencePort = {
    list: async () => structuredClone(questionsList),
    refresh: async id => structuredClone(questionsList.find(a => a.id === id) ?? null),
    respond: async () => {},
    observe: async () => ({ mode: 'online', observedAt: new Date().toISOString(), reason: '在线', source: 'bluetooth' }),
    speak: async hostId => {
      speakCalls.push(String(hostId));
      if (hostId === 'srv_mini' && holdMini !== undefined && holdMacbook !== null) {
        // handled below when holding
      }
      if (hostId === 'srv_mini' && holdMini) return new Promise<SpeechResult>(r => { holdMini = r; });
      if (hostId === 'srv_macbook' && holdMacbook) return new Promise<SpeechResult>(r => { holdMacbook = r; });
      return hostResults[String(hostId)] ?? { played: false, detail: '未知主机' };
    },
    cancelSpeech: async (hostId, id) => {
      cancels.push([hostId, id]);
      if (hostId === 'srv_mini') holdMini?.({ played: false, cancelled: true, detail: '语音播放已取消' });
      if (hostId === 'srv_macbook') holdMacbook?.({ played: false, cancelled: true, detail: '语音播放已取消' });
    },
    hosts: async () => [
      { id: 'srv_mini', name: 'Mac Mini', online: true },
      { id: 'srv_macbook', name: 'MacBook', online: true },
    ],
    selfId: () => 'srv_mini',
    remoteSpeechEnabled: async () => true,
  };

  const runtime = new PresenceRuntime(dir, port, () => now);
  await runtime.start();
  try {
    await runtime.configureLocalSpeech(true);
    await runtime.configure({ mode: 'online', paused: false, speechEnabled: true, sourceHostId: 'srv_macbook' });
    await eventually(() => (runtime.snapshot().speech?.length ?? 0) === 2);

    // 1. 一成一败：任一 played 即 notified，不报 speechError，不重试已提醒提问
    assert.equal(runtime.snapshot().error, null, '任一目标主机播放成功时不应记 speechError');
    assert.deepEqual(
      runtime.snapshot().speech?.map(e => [e.hostId, e.played]),
      [['srv_mini', true], ['srv_macbook', false]],
    );
    now += 10_000;
    await runtime.refresh();
    assert.equal(speakCalls.length, 2, '任一主机成功后该提问已标为 notified，不应重复播报');

    // 重启后也不应因最后一条记录为 false 而误报 speechError
    await runtime.stop();
    const restarted = new PresenceRuntime(dir, port, () => now);
    await restarted.start();
    try {
      assert.equal(restarted.snapshot().error, null, '重启后已 notified 的批次不应误报上次语音未确认播放');

      // 2. 全部失败：记 speechError 并按冷却重试
      now += 180_001;
      speakCalls = [];
      hostResults = {
        srv_mini: { played: false, detail: '本机音频失败', retryAt: now + 180_000 },
        srv_macbook: { played: false, detail: '远端音频失败', retryAt: now + 180_000 },
      };
      questionsList.push({ ...agent(), id: 'agent-2', pendingPermissions: [{ ...request(), id: 'req-2' }] });
      await restarted.refresh();
      await eventually(() => speakCalls.length === 2 && restarted.snapshot().error !== null);
      assert.match(restarted.snapshot().error ?? '', /音频失败/);

      // 冷却期内不重试
      now += 10_000;
      await restarted.refresh();
      assert.equal(speakCalls.length, 2);

      // 冷却结束后重试，且播报中途关闭本机开关只取消 srv_mini，不取消 srv_macbook
      now += 180_001;
      let resolveMini!: (res: SpeechResult) => void;
      let resolveMacbook!: (res: SpeechResult) => void;
      port.speak = async hostId => {
        speakCalls.push(String(hostId));
        if (hostId === 'srv_mini') return new Promise<SpeechResult>(r => { resolveMini = r; });
        return new Promise<SpeechResult>(r => { resolveMacbook = r; });
      };
      port.cancelSpeech = async (hostId, id) => {
        cancels.push([hostId, id]);
        if (hostId === 'srv_mini') resolveMini?.({ played: false, cancelled: true, detail: '语音播放已取消' });
        if (hostId === 'srv_macbook') resolveMacbook?.({ played: false, cancelled: true, detail: '语音播放已取消' });
      };
      await restarted.refresh();
      await eventually(() => speakCalls.length === 4);

      await restarted.configureLocalSpeech(false);
      assert.equal(cancels.length, 1);
      assert.equal(cancels[0]![0], 'srv_mini', '关闭本机播放只应取消本机正在播放的语音');

      resolveMacbook({ played: true, engine: 'neural' });
      await eventually(() => restarted.snapshot().error === null);
    } finally {
      await restarted.stop();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('1737-speech-local 审阅项 1：两台来源主机均为自动（sourceHostId=null）且均未显式保存时，提问只在本机播；远端显式开启后两台都播', async () => {
  const dirA = await mkdtemp(join(tmpdir(), 'presence-auto-a-'));
  const dirB = await mkdtemp(join(tmpdir(), 'presence-auto-b-'));
  let now = 5_000_000;
  const spokenOnA: Array<string | null> = [];
  const questionsA: QuestionAgent[] = [agent()];

  // 模拟对端主机 B：sourceHostId 也为 null（自动），未显式保存过 localSpeechEnabled
  const portB: PresencePort = {
    list: async () => [],
    refresh: async () => null,
    respond: async () => {},
    observe: async () => ({ mode: 'online', observedAt: new Date().toISOString(), reason: '在线', source: 'manual' }),
    speak: async () => ({ played: true, engine: 'neural' }),
    cancelSpeech: async () => {},
    hosts: async () => [
      { id: 'srv_b', name: 'Host B', online: true },
      { id: 'srv_a', name: 'Host A', online: true },
    ],
    selfId: () => 'srv_b',
  };
  const runtimeB = new PresenceRuntime(dirB, portB, () => now);
  await runtimeB.start();
  await runtimeB.configure({ mode: 'online', paused: false, speechEnabled: true, sourceHostId: null });

  const portA: PresencePort & { remoteSpeechState?: (hostId: string) => Promise<{ enabled: boolean; configured: boolean }> } = {
    list: async () => structuredClone(questionsA),
    refresh: async id => structuredClone(questionsA.find(a => a.id === id) ?? null),
    respond: async () => {},
    observe: async () => ({ mode: 'online', observedAt: new Date().toISOString(), reason: '在线', source: 'manual' }),
    speak: async hostId => {
      spokenOnA.push(hostId);
      return { played: true, engine: 'neural' };
    },
    cancelSpeech: async () => {},
    hosts: async () => [
      { id: 'srv_a', name: 'Host A', online: true },
      { id: 'srv_b', name: 'Host B', online: true },
    ],
    selfId: () => 'srv_a',
    // 对端 B 的本机默认值为 true，但未显式保存（configured: false）
    remoteSpeechEnabled: async () => runtimeB.localSpeechEnabled(),
    remoteSpeechState: async () => ({
      enabled: runtimeB.localSpeechEnabled(),
      configured: (runtimeB as unknown as { localSpeechConfigured?: () => boolean }).localSpeechConfigured?.() ?? false,
    }),
  };

  const runtimeA = new PresenceRuntime(dirA, portA, () => now);
  await runtimeA.start();
  try {
    await runtimeA.configure({ mode: 'online', paused: false, speechEnabled: true, sourceHostId: null });
    await eventually(() => spokenOnA.length >= 1);
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.deepEqual(spokenOnA, ['srv_a'], '两台都是自动且都未显式保存时，提问只应在本机 srv_a 播报');

    // 当 B 显式保存开启“在这台电脑播放”后，新提问应在两台各播一次
    await runtimeB.configureLocalSpeech(true);
    now += 180_001;
    questionsA.push({ ...agent(), id: 'agent-auto-2', pendingPermissions: [{ ...request(), id: 'req-auto-2' }] });
    await runtimeA.refresh();
    await eventually(() => spokenOnA.length === 3);
    assert.deepEqual(spokenOnA.slice(1), ['srv_a', 'srv_b']);
  } finally {
    await runtimeA.stop();
    await runtimeB.stop();
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  }
});

test('1737-speech-local 审阅项 2：远端旧版插件缺少 presence.local-speech RPC 时回退为“对方是我的来源主机才播”；超时与离线仍跳过', async () => {
  const { PresenceHosts } = await import('../server/presence-port.ts');
  const { DeadlineError } = await import('../server/core/hosts.ts');
  const dir = await mkdtemp(join(tmpdir(), 'presence-legacy-rpc-'));
  let now = 6_000_000;
  const spoken: Array<string | null> = [];
  let sourceRpcMode: 'missing' | 'timeout' = 'missing';
  const questionsList: QuestionAgent[] = [agent()];

  // 通过真实 PresenceHosts 验证 RPC 错误识别与回退逻辑
  const fakeOrigin = {
    getLastServerInfoMessage: () => ({ serverId: 'srv_mini' }),
    listHosts: async () => ({
      self: { serverId: 'srv_mini', label: 'Mac Mini' },
      hosts: [
        { serverId: 'srv_macbook', label: 'MacBook', enabled: true, status: 'online' },
        { serverId: 'srv_other_old', label: 'Old Host', enabled: true, status: 'online' },
        { serverId: 'srv_offline_src', label: 'Offline Host', enabled: true, status: 'offline' },
      ],
    }),
  };
  const hosts = new PresenceHosts(fakeOrigin as never);
  hosts.invokePlugin = async (_hostId: string, method: string) => {
    if (method === 'presence.local-speech') {
      if (_hostId === 'srv_macbook' && sourceRpcMode === 'timeout') {
        throw new DeadlineError('来源主机响应超时');
      }
      throw new Error(`Plugin github-subscriptions does not contribute RPC ${method}`);
    }
    throw new Error(`unexpected ${method}`);
  };

  const port: PresencePort & { remoteSpeechState?: (hostId: string) => Promise<{ enabled: boolean; configured: boolean }> } = {
    list: async () => structuredClone(questionsList),
    refresh: async id => structuredClone(questionsList.find(a => a.id === id) ?? null),
    respond: async () => {},
    observe: async () => ({ mode: 'online', observedAt: new Date().toISOString(), reason: '在线', source: 'manual' }),
    speak: async hostId => {
      spoken.push(hostId);
      return { played: true, engine: 'neural' };
    },
    cancelSpeech: async () => {},
    hosts: () => hosts.hosts(),
    selfId: () => 'srv_mini',
    remoteSpeechEnabled: hostId => hosts.remoteSpeechEnabled(hostId),
    remoteSpeechState: hostId => (hosts as unknown as { remoteSpeechState: (id: string) => Promise<{ enabled: boolean; configured: boolean }> }).remoteSpeechState(hostId),
  };

  const runtime = new PresenceRuntime(dir, port, () => now);
  await runtime.start();
  try {
    // 1. 对方旧版无此 RPC：只有作为 sourceHostId 的 srv_macbook 会播报，srv_other_old 不播
    await runtime.configure({ mode: 'online', paused: false, speechEnabled: true, sourceHostId: 'srv_macbook' });
    await eventually(() => spoken.length === 1);
    assert.deepEqual(spoken, ['srv_macbook'], '旧版插件缺少 RPC 时，来源主机应回退播报，非来源旧主机不播');

    // 2. 来源主机超时（非方法不存在）：必须跳过，不向超时主机发 speak
    sourceRpcMode = 'timeout';
    now += 180_001;
    questionsList.push({ ...agent(), id: 'agent-timeout', pendingPermissions: [{ ...request(), id: 'req-timeout' }] });
    await runtime.refresh();
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(spoken.length, 1, '来源主机查询超时时必须跳过，不应继续播报');
  } finally {
    await runtime.stop();
    await hosts.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('1737-speech-local 审阅项 3 & 4：任一台 played 立即落盘 notified 且不阻塞后续提问，卡住主机稍后返回再补记录；全部主机关闭时 hasSpeechTarget=false', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'presence-fast-notified-'));
  let now = 7_000_000;
  const speakCalls: Array<[string | null, string]> = [];
  const questionsList: QuestionAgent[] = [agent()];
  let resolveStuckMacbook!: (res: SpeechResult) => void;
  let remoteEnabled = true;

  const port: PresencePort & { remoteSpeechState?: (hostId: string) => Promise<{ enabled: boolean; configured: boolean }> } = {
    list: async () => structuredClone(questionsList),
    refresh: async id => structuredClone(questionsList.find(a => a.id === id) ?? null),
    respond: async () => {},
    observe: async () => ({ mode: 'online', observedAt: new Date().toISOString(), reason: '在线', source: 'manual' }),
    speak: async (hostId, id) => {
      speakCalls.push([hostId, id]);
      if (hostId === 'srv_macbook' && speakCalls.filter(([h]) => h === 'srv_macbook').length === 1) {
        return new Promise<SpeechResult>(r => { resolveStuckMacbook = r; });
      }
      return { played: true, engine: 'neural' };
    },
    cancelSpeech: async () => {},
    hosts: async () => [
      { id: 'srv_mini', name: 'Mac Mini', online: true },
      { id: 'srv_macbook', name: 'MacBook', online: true },
    ],
    selfId: () => 'srv_mini',
    remoteSpeechEnabled: async () => remoteEnabled,
    remoteSpeechState: async () => ({ enabled: remoteEnabled, configured: true }),
  };

  const runtime = new PresenceRuntime(dir, port, () => now);
  await runtime.start();
  try {
    await runtime.configureLocalSpeech(true);
    await runtime.configure({ mode: 'online', paused: false, speechEnabled: true, sourceHostId: 'srv_macbook' });

    // srv_mini 已立即返回 played:true，srv_macbook 仍卡住未返回
    await eventually(() => (runtime.snapshot().speech?.length ?? 0) === 1);
    const diskWhileStuck = JSON.parse(await readFile(join(dir, 'presence.json'), 'utf8'));
    assert.equal(diskWhileStuck.notified.length, 1, '任一台主机 played 后应立即写入 notified，不等卡住主机');
    assert.equal(diskWhileStuck.speech.length, 1);
    assert.equal(diskWhileStuck.speech[0].hostId, 'srv_mini');

    // srv_macbook 仍在卡住期间，冷却过后新提问到达，后续提问不被卡住主机阻塞
    now += 180_001;
    questionsList.push({ ...agent(), id: 'agent-next', pendingPermissions: [{ ...request(), id: 'req-next' }] });
    await runtime.refresh();
    await eventually(() => speakCalls.some(([h, qid]) => h === 'srv_mini' && qid !== diskWhileStuck.notified[0]));

    // 卡住的 srv_macbook 稍后返回失败回执，补写 speech 记录且不标错
    resolveStuckMacbook({ played: false, detail: '来源主机响应超时' });
    await eventually(() => (runtime.snapshot().speech?.filter(s => s.id === diskWhileStuck.notified[0]).length ?? 0) === 2);
    assert.equal(runtime.snapshot().error, null);

    // 审阅项 4：当所有主机开关都关时，snapshot().hasSpeechTarget 为 false
    remoteEnabled = false;
    const allOffSnap = await runtime.configureLocalSpeech(false);
    assert.equal((allOffSnap as { hasSpeechTarget?: boolean }).hasSpeechTarget, false, '所有主机播放开关均关闭时 hasSpeechTarget 应为 false');
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('1737-speech-one-switch：speechEnabled=false 兼容忽略且不再阻止或取消播报；本机播放开关关闭时本机不播', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'presence-one-switch-'));
  let now = 8_000_000;
  const spoken: Array<[string | null, string]> = [];
  const cancels: Array<[string | null, string]> = [];
  const questionsList: QuestionAgent[] = [agent()];
  let holdMini: ((res: SpeechResult) => void) | null = null;

  // 旧 presence.json 里 speechEnabled 为 false
  await writeFile(
    join(dir, 'presence.json'),
    JSON.stringify({
      settings: { mode: 'online', paused: false, speechEnabled: false, sourceHostId: null },
      questions: [],
      notified: [],
    }),
  );

  const port: PresencePort & { remoteSpeechState?: (hostId: string) => Promise<{ enabled: boolean; configured: boolean }> } = {
    list: async () => structuredClone(questionsList),
    refresh: async id => structuredClone(questionsList.find(a => a.id === id) ?? null),
    respond: async () => {},
    observe: async () => ({ mode: 'online', observedAt: new Date().toISOString(), reason: '在线', source: 'manual' }),
    speak: async (hostId, id) => {
      spoken.push([hostId, id]);
      if (holdMini) return new Promise<SpeechResult>(r => { holdMini = r; });
      return { played: true, engine: 'neural' };
    },
    cancelSpeech: async (hostId, id) => {
      cancels.push([hostId, id]);
      holdMini?.({ played: false, cancelled: true, detail: '语音播放已取消' });
    },
    hosts: async () => [{ id: 'srv_mini', name: 'Mac Mini', online: true }],
    selfId: () => 'srv_mini',
  };

  const runtime = new PresenceRuntime(dir, port, () => now);
  await runtime.start();
  try {
    // 1. 旧配置 speechEnabled=false 读取不报错，且只要本机播放开即正常播报
    await eventually(() => spoken.length === 1);
    assert.equal(spoken[0]![0], 'srv_mini', '旧配置 speechEnabled=false 不应再阻止播报');

    // 2. 通过 configure 传入 speechEnabled=false 不报错，也不取消正在播放的语音
    now += 180_001;
    holdMini = () => {};
    questionsList.push({ ...agent(), id: 'agent-2', pendingPermissions: [{ ...request(), id: 'req-2' }] });
    await runtime.refresh();
    await eventually(() => spoken.length === 2);
    await runtime.configure({ mode: 'online', paused: false, speechEnabled: false, sourceHostId: null });
    assert.equal(cancels.length, 0, 'configure 传入 speechEnabled=false 不应取消在播语音');

    // 3. 关闭本机播放开关时立即取消在播语音，且之后新提问本机不再播放
    await runtime.configureLocalSpeech(false);
    await eventually(() => cancels.length === 1);
    assert.equal(cancels[0]![0], 'srv_mini');
    holdMini = null;
    now += 180_001;
    questionsList.push({ ...agent(), id: 'agent-3', pendingPermissions: [{ ...request(), id: 'req-3' }] });
    await runtime.refresh();
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(spoken.length, 2, '本机播放开关关闭后不应再在本机播报');
  } finally {
    holdMini?.({ played: false, cancelled: true });
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('1737-presence-fast-switch：慢端口（observe/远程探测各延迟 2 秒）下 configure 与 changeBluetoothTarget 在 200ms 内返回新状态，且在途旧扫描结束后自动补跑新扫描', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'presence-fast-switch-'));
  const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  let slowPort = false;
  let aborted = false;
  const questionsList: QuestionAgent[] = [];
  const responses: unknown[] = [];
  let observeCalls = 0;

  const sleepAbortable = (ms: number) =>
    new Promise<void>(resolve => {
      if (aborted) { resolve(); return; }
      const timer = setTimeout(resolve, ms);
      const poll = setInterval(() => {
        if (aborted) { clearTimeout(timer); clearInterval(poll); resolve(); }
      }, 20);
      poll.unref?.();
    });

  const port: PresencePort = {
    list: async () => structuredClone(questionsList),
    refresh: async id => structuredClone(questionsList.find(a => a.id === id) ?? null),
    respond: async (...args) => { responses.push(args); },
    observe: async () => {
      observeCalls += 1;
      if (slowPort) await sleepAbortable(2000);
      return { mode: 'online', observedAt: new Date().toISOString(), reason: '来源主机蓝牙在线', source: 'bluetooth' };
    },
    speak: async () => ({ played: true, engine: 'neural' }),
    cancelSpeech: async () => {},
    hosts: async () => [
      { id: 'srv_mini', name: 'Mac Mini', online: true },
      { id: 'srv_macbook', name: 'MacBook', online: true },
    ],
    selfId: () => 'srv_mini',
    remoteSpeechState: async () => {
      if (slowPort) await sleepAbortable(2000);
      return { enabled: true, configured: true };
    },
  };

  const runtime = new PresenceRuntime(dir, port);
  await runtime.start();
  try {
    await runtime.configureLocalSpeech(false);
    await runtime.configure({ mode: 'auto', paused: false, speechEnabled: true, sourceHostId: 'srv_macbook' });
    await runtime.refresh();

    // 开启慢端口（observe 2s + remoteSpeechState 2s），先启动一轮在途的 5s 轮询旧扫描
    slowPort = true;
    questionsList.push(agent());
    const inflightOldScan = runtime.refresh();
    await delay(30);

    // 1. 在途旧扫描进行中切到离线：configure 不等待 2s 慢端口，立即返回手动离线快照
    const tOffline = performance.now();
    const snapOffline = await runtime.configure({
      mode: 'offline',
      paused: false,
      speechEnabled: true,
      sourceHostId: 'srv_macbook',
    });
    const offlineElapsed = performance.now() - tOffline;
    assert.ok(offlineElapsed < 1000, `configure(offline) 不应等待 2s 慢端口，实际耗时 ${offlineElapsed.toFixed(1)}ms`);
    assert.equal(snapOffline.settings.mode, 'offline');
    assert.equal(snapOffline.observation.mode, 'offline');
    assert.equal(snapOffline.observation.source, 'manual');
    assert.match(snapOffline.observation.reason, /手动离线/);

    // 不额外手动调 refresh()：在途旧扫描结束后必须自动补跑新扫描，在离线模式下更新原因且不自动代答
    await inflightOldScan;
    await eventually(() => runtime.snapshot().questions[0]?.reason === '离线：已通知总控，等待回答');
    assert.equal(responses.length, 0);

    // 2. 切回自动模式：configure 也不等待慢端口，且 observation 立即标为“正在读取来源主机在场状态”
    const tAuto = performance.now();
    const snapAuto = await runtime.configure({
      mode: 'auto',
      paused: false,
      speechEnabled: true,
      sourceHostId: 'srv_macbook',
    });
    const autoElapsed = performance.now() - tAuto;
    assert.ok(autoElapsed < 1000, `configure(auto) 不应等待 2s 慢端口，实际耗时 ${autoElapsed.toFixed(1)}ms`);
    assert.equal(snapAuto.settings.mode, 'auto');
    assert.equal(snapAuto.observation.mode, 'unknown');
    assert.equal(snapAuto.observation.reason, '正在读取来源主机在场状态');

    // 3. changeBluetoothTarget 同样不阻塞等待慢扫描，且在旧扫描结束后触发新采样
    const callsBeforeBt = observeCalls;
    const tBt = performance.now();
    const btSaved = await runtime.changeBluetoothTarget(
      'srv_macbook',
      (l, r) => l === r,
      async () => 'anchor-updated',
    );
    const btElapsed = performance.now() - tBt;
    assert.equal(btSaved, 'anchor-updated');
    assert.ok(btElapsed < 1000, `changeBluetoothTarget 不应等待 2s 慢扫描，实际耗时 ${btElapsed.toFixed(1)}ms`);
    assert.equal(runtime.snapshot().observation.reason, '设备正在切换，等待来源主机采样');
    slowPort = false;
    aborted = true;
    await runtime.refresh();
    assert.ok(observeCalls > callsBeforeBt, '设备切换后应补跑新一轮 observe');
  } finally {
    slowPort = false;
    aborted = true;
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('1737-presence-fast-switch：scan 并行执行 observe/hosts/list，远程语音状态缓存 60 秒且在主机或设置变化时失效，单轮扫描合并写盘', async () => {
  const { stat, utimes } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(), 'presence-parallel-cache-'));
  const delay = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  let now = 10_000_000;
  let trackConcurrency = false;
  let inFlightSteps = 0;
  let maxConcurrentSteps = 0;
  let releaseBarrier: (() => void) | null = null;
  let remoteProbes = 0;
  let hostExtraOnline = false;
  const questionsList: QuestionAgent[] = [];

  const enterParallelStep = async () => {
    if (!trackConcurrency) return;
    inFlightSteps += 1;
    if (inFlightSteps > maxConcurrentSteps) maxConcurrentSteps = inFlightSteps;
    if (inFlightSteps === 3) releaseBarrier?.();
    await new Promise<void>(resolve => {
      if (maxConcurrentSteps >= 3) { resolve(); return; }
      const prev = releaseBarrier;
      releaseBarrier = () => { prev?.(); resolve(); };
    });
    inFlightSteps -= 1;
  };

  const port: PresencePort = {
    list: async () => {
      await enterParallelStep();
      return structuredClone(questionsList);
    },
    refresh: async id => structuredClone(questionsList.find(a => a.id === id) ?? null),
    respond: async () => {},
    observe: async () => {
      await enterParallelStep();
      return { mode: 'online', observedAt: new Date().toISOString(), reason: '蓝牙在场', source: 'bluetooth' };
    },
    speak: async () => ({ played: true, engine: 'neural' }),
    cancelSpeech: async () => {},
    hosts: async () => {
      await enterParallelStep();
      return [
        { id: 'srv_mini', name: 'Mac Mini', online: true },
        { id: 'srv_macbook', name: 'MacBook', online: true },
        ...(hostExtraOnline ? [{ id: 'srv_extra', name: 'Extra Mac', online: true }] : []),
      ];
    },
    selfId: () => 'srv_mini',
    remoteSpeechState: async () => {
      remoteProbes += 1;
      return { enabled: true, configured: true };
    },
  };

  const runtime = new PresenceRuntime(dir, port, () => now);
  await runtime.start();
  try {
    await runtime.configureLocalSpeech(false);
    await runtime.configure({ mode: 'auto', paused: false, speechEnabled: true, sourceHostId: 'srv_macbook' });
    await runtime.refresh();
    const probesAfterSetup = remoteProbes;

    // 1. 60 秒内多次 5s 轮询命中缓存，不再跨主机探测
    now += 5_000;
    await runtime.refresh();
    now += 20_000;
    await runtime.refresh();
    now += 25_000;
    await runtime.refresh();
    assert.equal(remoteProbes, probesAfterSetup, '60 秒缓存有效期内不应每轮扫描重复跨主机探测');

    // 2. 独立步骤并行（无真实时钟阈值抖动：通过并发屏障验证 observe + hosts + list 同时在途数为 3）
    trackConcurrency = true;
    await runtime.refresh();
    trackConcurrency = false;
    assert.ok(maxConcurrentSteps >= 3, 'scan 内的 observe、hosts、list 应同时并发执行（自动模式按主机数并发 observe）');

    // 3. 超过 60 秒后缓存过期重新探测
    now += 15_000; // 累计 65s > 60s
    await runtime.refresh();
    assert.equal(remoteProbes, probesAfterSetup + 1, '超过 60 秒 TTL 后应重新跨主机探测');

    // 4. 主机列表变化立即使缓存失效
    hostExtraOnline = true;
    now += 1_000;
    await runtime.refresh();
    assert.ok(remoteProbes > probesAfterSetup + 1, '主机列表变化时应使远程语音状态缓存失效');

    // 5. 本机设置变化立即使缓存失效
    const probesBeforeConfig = remoteProbes;
    await runtime.configure({ mode: 'online', paused: false, speechEnabled: true, sourceHostId: 'srv_macbook' });
    await runtime.refresh();
    assert.ok(remoteProbes > probesBeforeConfig, '本机设置变化时应使远程语音状态缓存失效');

    // 6. 单轮扫描合并写盘：空闲轮询无问题变化时不重复改写 presence.json
    const stateFile = join(dir, 'presence.json');
    for (let i = 0; i < 8; i++) {
      questionsList.push({
        id: `batch-agent-${i}`,
        title: `批量会话 ${i}`,
        pendingPermissions: [{ ...request(), id: `batch-req-${i}`, input: { questions: [{ ...prompt, question: '是否合并 PR #1737？' }] } }],
      });
    }
    await runtime.refresh();
    assert.equal(runtime.snapshot().questions.length, 8);
    // 两台远端分别写入语音回执。两条都落盘后才比较空闲扫描的 mtime。
    await eventually(() => {
      const speech = runtime.snapshot().speech ?? [];
      return ['srv_macbook', 'srv_extra'].every(hostId => speech.some(receipt => receipt.hostId === hostId && receipt.played));
    });
    await utimes(stateFile, 1, 1);
    const statAfterBatch = await stat(stateFile);
    await runtime.refresh();
    const statAfterIdle = await stat(stateFile);
    assert.equal(statAfterIdle.mtimeMs, statAfterBatch.mtimeMs, '无状态变化的空闲扫描不应重复写盘');
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('PR #31 审阅项 1：真正播报前实时探测远端语音开关（不用 60 秒扫描缓存），探测失败不缓存，且对端 presence.speak 在本机关闭时拒绝出声', async () => {
  const { presenceModule } = await import('../server/modules/answer-presence/index.ts');
  const dir = await mkdtemp(join(tmpdir(), 'presence-realtime-speak-'));
  let now = 20_000_000;
  let remoteEnabled = true;
  let remoteFailOnce = false;
  const spokenHosts: Array<string | null> = [];
  const questionsList: QuestionAgent[] = [];

  const port: PresencePort = {
    list: async () => structuredClone(questionsList),
    refresh: async id => structuredClone(questionsList.find(a => a.id === id) ?? null),
    respond: async () => {},
    observe: async () => ({ mode: 'online', observedAt: new Date().toISOString(), reason: '蓝牙在线', source: 'bluetooth' }),
    speak: async hostId => {
      spokenHosts.push(hostId);
      return { played: true, engine: 'neural' };
    },
    cancelSpeech: async () => {},
    hosts: async () => [
      { id: 'srv_mini', name: 'Mac Mini', online: true },
      { id: 'srv_macbook', name: 'MacBook', online: true },
    ],
    selfId: () => 'srv_mini',
    remoteSpeechState: async () => {
      if (remoteFailOnce) {
        remoteFailOnce = false;
        throw new Error('来源主机中转瞬时超时');
      }
      return { enabled: remoteEnabled, configured: true };
    },
  };

  const runtime = new PresenceRuntime(dir, port, () => now);
  await runtime.start();
  try {
    await runtime.configureLocalSpeech(false);
    await runtime.configure({ mode: 'online', paused: false, speechEnabled: true, sourceHostId: 'srv_macbook' });
    await runtime.refresh();
    assert.equal(runtime.snapshot().hasSpeechTarget, true, '初始扫描应发现远端 srv_macbook 开启语音');

    // 1. 仅过 5 秒（60 秒扫描缓存尚未过期），对方主机关闭了本机播放开关；新问题到达时必须实时核对，不向对方播报
    now += 5_000;
    remoteEnabled = false;
    questionsList.push(agent());
    await runtime.refresh();
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.deepEqual(spokenHosts, [], '对方关闭本机播放后，60 秒内来新提问也不得用旧缓存向对方发 speak');
    assert.equal(runtime.snapshot().hasSpeechTarget, false);

    // 2. 探测失败（瞬时中转超时）不缓存 60 秒：下一轮（仅隔 5 秒）恢复后立即可探测并播报
    now += 180_001;
    remoteEnabled = true;
    remoteFailOnce = true;
    await runtime.refresh();
    assert.equal(runtime.snapshot().hasSpeechTarget, false, '当次探测超时应判定暂无可用目标');

    now += 5_000; // 距失败仅 5 秒，远小于 60 秒
    questionsList.push({ ...agent(), id: 'agent-after-recover', pendingPermissions: [{ ...request(), id: 'req-recover' }] });
    await runtime.refresh();
    await eventually(() => spokenHosts.length === 1);
    assert.deepEqual(spokenHosts, ['srv_macbook'], '探测超时不应被缓存 60 秒，下一轮恢复后应正常向对方播报');
    assert.equal(runtime.snapshot().hasSpeechTarget, true);

    // 3. 接收端加固：presence.speak 处理时核对自身本机播放开关，关闭时返回 played:false 且不调用底层发声
    const handlers = new Map<string, (input: any) => Promise<any>>();
    let localHardwareSpeakCalls = 0;
    const dispose = presenceModule.register({
      server: {
        handle: (contract: { name: string }, fn: (input: any) => Promise<any>) => { handlers.set(contract.name, fn); },
        addHook: () => () => {},
      },
      services: {
        main: {
          readyPresence: async () => runtime,
          presenceHosts: {
            localSpeech: async () => { localHardwareSpeakCalls += 1; return { played: true, engine: 'neural' }; },
            localCancel: () => false,
          },
        },
      },
    } as any);
    try {
      const speakRpc = handlers.get('presence.speak')!;
      assert.ok(speakRpc, '应注册 presence.speak RPC');
      // 当前 runtime 本机播放为 false：即使被外部误调 presence.speak 也拒绝出声
      const blockedRes = await speakRpc({ id: 'q-test', text: '测试提醒' });
      assert.equal(blockedRes.played, false);
      assert.equal(localHardwareSpeakCalls, 0, '本机语音开关关闭时 presence.speak 不应调用底层发声');

      // 开启本机播放后 presence.speak 正常播放
      await runtime.configureLocalSpeech(true);
      const allowedRes = await speakRpc({ id: 'q-test-2', text: '测试提醒' });
      assert.equal(allowedRes.played, true);
      assert.equal(localHardwareSpeakCalls, 1);
    } finally {
      dispose?.();
    }
  } finally {
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('PR #31 审阅项 2：configure 写盘期间启动的旧设置扫描不会覆盖新模式或误代答；自动模式仅切暂停时保留原在场观测', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'presence-write-race-'));
  const questionsList: QuestionAgent[] = [agent()];
  const responses: unknown[] = [];
  let holdObserve = false;
  let observeEntered!: () => void;
  let releaseObserve!: (obs: Awaited<ReturnType<PresencePort['observe']>>) => void;

  const port: PresencePort = {
    list: async () => structuredClone(questionsList),
    refresh: async id => structuredClone(questionsList.find(a => a.id === id) ?? null),
    respond: async (...args) => { responses.push(args); },
    observe: async () => {
      if (holdObserve) {
        observeEntered?.();
        return new Promise(resolve => { releaseObserve = resolve; });
      }
      return { mode: 'online', observedAt: new Date().toISOString(), reason: 'iPhone 信号 -50dBm', source: 'bluetooth' };
    },
    speak: async () => ({ played: true, engine: 'neural' }),
    cancelSpeech: async () => {},
    hosts: async () => [],
  };

  const runtime = new PresenceRuntime(dir, port);
  await runtime.start();
  try {
    // 先在自动模式（暂停态）下完成初始状态准备
    await runtime.configure({ mode: 'auto', paused: true, speechEnabled: true, sourceHostId: null });
    await runtime.refresh();
    assert.equal(runtime.snapshot().observation.mode, 'online');
    assert.equal(runtime.snapshot().observation.reason, 'iPhone 信号 -50dBm');

    // 顺手改验证：自动模式下仅切换 paused（模式与来源主机均未变），保留原有蓝牙观测而非置为未知
    const snapUnpausedAuto = await runtime.configure({ mode: 'auto', paused: false, speechEnabled: true, sourceHostId: null });
    assert.equal(snapUnpausedAuto.observation.mode, 'online', '自动模式下仅切暂停不应把观测重置为未知');
    assert.equal(snapUnpausedAuto.observation.reason, 'iPhone 信号 -50dBm');
    const snapPausedAuto = await runtime.configure({ mode: 'auto', paused: true, speechEnabled: true, sourceHostId: null });
    assert.equal(snapPausedAuto.observation.mode, 'online');
    await runtime.refresh();

    // 必改竞态验证：从自动（暂停）切到手动在线（取消暂停）的 persist 写盘窗口内，5 秒轮询触发了一轮旧设置（auto）扫描并返回离线
    holdObserve = true;
    const entered = new Promise<void>(resolve => { observeEntered = resolve; });

    // 启动 configure（此时正在异步 persist 写盘，this.state.settings 尚未切换为 online）
    const configuring = runtime.configure({ mode: 'online', paused: false, speechEnabled: true, sourceHostId: null });
    // 紧接在同一事件循环 tick 触发轮询扫描：该扫描在写盘完成前读取旧 auto 设置进入 observe()
    const racingScan = runtime.refresh();
    await entered;

    // 等 configure 写盘并返回（此时用户设置已是手动在线且未暂停）
    const snapOnline = await configuring;
    assert.equal(snapOnline.settings.mode, 'online');
    assert.equal(snapOnline.observation.mode, 'online');

    // 让那轮写盘期间启动的旧扫描返回“蓝牙离线”观测结果
    holdObserve = false;
    releaseObserve({ mode: 'offline', observedAt: new Date().toISOString(), reason: '蓝牙离开', source: 'bluetooth' });
    await racingScan;
    await runtime.refresh();

    assert.equal(responses.length, 0, '切到手动在线后，写盘窗口启动的旧扫描绝不能触发离线自动代答');
    assert.equal(runtime.snapshot().observation.mode, 'online', '旧扫描不能覆盖手动在线观测状态');
    assert.equal(runtime.snapshot().questions[0]?.state, 'pending');
  } finally {
    holdObserve = false;
    releaseObserve?.({ mode: 'unknown', observedAt: null, reason: '关闭', source: 'unavailable' });
    await runtime.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('1808 自动模式：任一主机识别到设备即在线，其余情况一律离线', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'presence-merge-'));
  let readings: Record<string, () => Promise<PresenceObservation>> = {};
  let hostList = [{ id: 'srv_mini', name: 'Mac Mini', online: true }, { id: 'srv_macbook', name: 'MacBook', online: true }];
  const observed: Array<string | null> = [];
  const fresh = () => new Date().toISOString();
  const port: PresencePort = {
    list: async () => [], refresh: async () => null, respond: async () => {},
    observe: async id => { observed.push(id); return readings[id ?? '']!(); },
    speak: async () => ({ played: true, engine: 'neural' }), cancelSpeech: async () => {},
    hosts: async () => structuredClone(hostList), selfId: () => 'srv_mini',
  };
  const runtime = new PresenceRuntime(dir, port);
  readings = { srv_mini: async () => ({ mode: 'unknown', observedAt: null, reason: '状态文件不可用或无效', source: 'unavailable' }), srv_macbook: async () => ({ mode: 'online', observedAt: fresh(), reason: '蓝牙采样状态', source: 'bluetooth' }) };
  await runtime.start();
  try {
    await runtime.configure({ mode: 'auto', paused: false, speechEnabled: true, sourceHostId: 'srv_macbook' });
    await runtime.refresh(); await runtime.refresh();
    assert.equal(runtime.snapshot().observation.mode, 'online');
    assert.match(runtime.snapshot().observation.reason, /MacBook识别到锚定设备/);
    assert.deepEqual(runtime.snapshot().observation.hosts?.map(host => [host.name, host.mode]), [['Mac Mini', 'unknown'], ['MacBook', 'online']], '自动模式列出每台主机的识别结果');

    readings.srv_macbook = async () => { throw new Error('host_offline'); };
    await runtime.refresh();
    assert.equal(runtime.snapshot().observation.mode, 'offline', '拿不到蓝牙状态不能算在线');
    assert.match(runtime.snapshot().observation.reason, /MacBook：无法连接/);
    assert.match(runtime.snapshot().observation.reason, /Mac Mini：状态文件不可用或无效/);

    readings.srv_macbook = async () => ({ mode: 'offline', observedAt: fresh(), reason: '蓝牙采样状态', source: 'bluetooth' });
    readings.srv_mini = async () => ({ mode: 'online', observedAt: fresh(), reason: '蓝牙采样状态', source: 'bluetooth' });
    await runtime.refresh();
    assert.equal(runtime.snapshot().observation.mode, 'online', '任一主机识别到即在线');
    assert.match(runtime.snapshot().observation.reason, /^Mac Mini识别到锚定设备$/);

    hostList = [{ id: 'srv_mini', name: 'Mac Mini', online: true }, { id: 'srv_macbook', name: 'MacBook', online: false }];
    readings.srv_mini = async () => ({ mode: 'unknown', observedAt: fresh(), reason: '设备未发现或蓝牙信号不可用', source: 'bluetooth' });
    await runtime.refresh(); // 主机列表与读取并行更新，下一轮才用新列表
    observed.length = 0;
    await runtime.refresh();
    assert.equal(runtime.snapshot().observation.mode, 'offline');
    assert.match(runtime.snapshot().observation.reason, /MacBook：主机离线/);
    assert.ok(!observed.includes('srv_macbook'), '离线主机不发起跨主机读取');
  } finally { await runtime.stop(); }
});

test('外部提醒播报（任务概览「需要你」）：只在在线时播报，播报后进入冷却，暂停时不播', async () => {
  const texts: string[] = [];
  let now = Date.now();
  const setup = await fixture({ speak: async (_host, _id, text) => { texts.push(text); return { played: true }; } }, () => now);
  try {
    assert.equal((await setup.runtime.announce('task-overview:2643:k1', '任务概览')).played, false, '默认不在线');
    await setup.runtime.configure({ ...setup.runtime.snapshot().settings, mode: 'online' });
    const first = await setup.runtime.announce('task-overview:2643:k1', '任务概览');
    assert.deepEqual(first, { played: true, unknown: false, reason: null });
    assert.deepEqual(texts, ['注意，任务概览，有一项需要你处理。']);
    assert.equal((await setup.runtime.announce('task-overview:2643:k2', '任务概览')).reason, '语音冷却中');
    now += 180_001;
    await setup.runtime.configure({ ...setup.runtime.snapshot().settings, paused: true });
    assert.equal((await setup.runtime.announce('task-overview:2643:k2', '任务概览')).played, false);
    assert.equal(texts.length, 1);
  } finally { await setup.close(); }
});

test('外部提醒播报：没收到回执时返回 unknown 并按提问的做法进入失败冷却；播放失败也进入冷却', async () => {
  let mode: 'throw' | 'fail' | 'ok' = 'throw';
  let attempts = 0;
  let now = Date.now();
  const setup = await fixture({ speak: async () => { attempts++; if (mode === 'throw') throw new Error('来源主机离线'); return mode === 'fail' ? { played: false, detail: '播放器忙' } : { played: true }; } }, () => now);
  try {
    await setup.runtime.configure({ ...setup.runtime.snapshot().settings, mode: 'online' });
    const unknown = await setup.runtime.announce('task-overview:2643:k1', '任务概览');
    assert.equal(unknown.played, false);
    assert.equal(unknown.unknown, true);
    assert.equal((await setup.runtime.announce('task-overview:2643:k1', '任务概览')).reason, '语音冷却中');
    assert.equal(attempts, 1);
    now += 180_001;
    mode = 'fail';
    const failed = await setup.runtime.announce('task-overview:2643:k2', '任务概览');
    assert.deepEqual([failed.played, failed.unknown], [false, false]);
    assert.equal((await setup.runtime.announce('task-overview:2643:k2', '任务概览')).reason, '语音冷却中');
    now += 180_001;
    mode = 'ok';
    assert.equal((await setup.runtime.announce('task-overview:2643:k2', '任务概览')).played, true);
    assert.equal(attempts, 3);
  } finally { await setup.close(); }
});
