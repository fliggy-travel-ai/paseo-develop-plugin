import test from 'node:test';
import assert from 'node:assert/strict';
import { parseQuotaResetAt, quotaRow } from '../shared/claude-accounts.ts';
import { installTsxAndReactNativeHooks } from './ui/presence-panel.ts';

installTsxAndReactNativeHooks();
const { registerQuotaResume, transformQuotaText } = await import('../client/quota-resume/register.tsx');

type RegisteredTransformer = {
  id: string;
  query: { itemType: string };
  transform: (input: { item: any; phase: 'streaming' | 'complete' }) => any;
};

type RegisteredRenderer = {
  kind: string;
  version: number;
  schema: typeof quotaRow;
  Component: unknown;
};

function createFakeClient(moduleState: 'running' | 'off' | 'error') {
  const transformers: RegisteredTransformer[] = [];
  const renderers: RegisteredRenderer[] = [];
  const removed: string[] = [];
  const pills: Array<{ agentId: string; label?: string }> = [];
  const client = {
    rpc: async (contract: { name: string }) => contract.name === 'claude-accounts.quota-waits'
      ? { waits: [] }
      : { modules: [{ id: 'usage.claudeAccounts', state: moduleState }] },
    paseo: { agents: { ref: (agentId: string) => ({ id: agentId, workspaceId: 'ws', refresh: async () => null }) } },
    addComposerPill(entry: { agentId: string; button: { label?: string } }) {
      pills.push({ agentId: entry.agentId, label: entry.button.label });
      return { update() {}, remove() { removed.push(`pill:${entry.agentId}`); } };
    },
    addTimelineTransformer(entry: RegisteredTransformer) {
      if (transformers.some(existing => existing.id === entry.id)) {
        throw new Error(`Duplicate timeline transformer: ${entry.id}`);
      }
      transformers.push(entry);
      return () => {
        removed.push(`transformer:${entry.id}`);
      };
    },
    addTimelineRenderer(entry: RegisteredRenderer) {
      renderers.push(entry);
      return () => {
        removed.push(`renderer:${entry.kind}`);
      };
    },
  };
  return { client, transformers, renderers, removed, pills };
}

function runHostTransform(transformers: RegisteredTransformer[], item: any, phase: 'streaming' | 'complete' = 'complete') {
  for (const transformer of transformers) {
    if (transformer.query.itemType !== item.type) continue;
    const result = transformer.transform({ item, phase });
    if (result !== undefined) return result;
  }
  return undefined;
}

test('registerQuotaResume 同时转换 error 和 assistant_message 额度提示，非额度 error 保持原样且单条目不重复出卡', async () => {
  const fake = createFakeClient('running');
  const dispose = registerQuotaResume(fake.client as never);
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(
    fake.transformers.map(t => ({ id: t.id, itemType: t.query.itemType })),
    [
      { id: 'quota-resume', itemType: 'assistant_message' },
      { id: 'quota-resume-error', itemType: 'error' },
      { id: 'quota-resume-notification', itemType: 'notification' },
    ],
  );
  assert.equal(fake.renderers.length, 1);
  assert.equal(fake.renderers[0]?.kind, 'quota-resume');

  const errorText = "You've hit your 5-hour limit · resets 2:50am (America/New_York)";
  const errorTransformed = runHostTransform(fake.transformers, { type: 'error', message: errorText });
  assert.deepEqual(errorTransformed, {
    items: [{
      type: 'plugin',
      kind: 'quota-resume',
      version: 1,
      data: { text: errorText, phase: 'complete' },
    }],
  });
  assert.equal(quotaRow.safeParse(errorTransformed.items[0].data).success, true);

  const notificationTransformed = runHostTransform(fake.transformers, {
    type: 'notification',
    level: 'error',
    message: errorText,
  });
  assert.deepEqual(notificationTransformed, {
    items: [{
      type: 'plugin',
      kind: 'quota-resume',
      version: 1,
      data: { text: errorText, phase: 'complete' },
    }],
  });

  const prefixedErrorText = `[System Error] ${errorText}`;
  const prefixedTransformed = runHostTransform(fake.transformers, { type: 'error', message: prefixedErrorText });
  assert.equal(prefixedTransformed?.items.length, 1);
  assert.equal(prefixedTransformed?.items[0].data.text, prefixedErrorText);

  const assistantTransformed = runHostTransform(fake.transformers, {
    type: 'assistant_message',
    text: errorText,
    messageId: 'msg-1',
  }, 'streaming');
  assert.deepEqual(assistantTransformed, {
    items: [{
      type: 'plugin',
      kind: 'quota-resume',
      version: 1,
      data: { text: errorText, messageId: 'msg-1', phase: 'streaming' },
    }],
  });
  assert.equal(quotaRow.safeParse(assistantTransformed.items[0].data).success, true);

  // 不含额度提示的 error、notification 和 assistant_message 保持原样
  assert.equal(runHostTransform(fake.transformers, { type: 'error', message: 'Connection reset by peer' }), undefined);
  assert.equal(runHostTransform(fake.transformers, { type: 'notification', level: 'info', message: 'Connected' }), undefined);
  assert.equal(runHostTransform(fake.transformers, { type: 'error', message: "You've hit your weekly limit · resets Mon 3pm" }), undefined);
  assert.equal(runHostTransform(fake.transformers, { type: 'assistant_message', text: '任务已完成' }), undefined);

  // 单个条目只会被对应 itemType 匹配一次，不会产生两张卡片
  const matchedForError = fake.transformers.filter(
    t => t.query.itemType === 'error' && t.transform({ item: { type: 'error', message: errorText }, phase: 'complete' }) !== undefined,
  );
  assert.equal(matchedForError.length, 1);

  dispose();
  assert.deepEqual(fake.removed, [
    'transformer:quota-resume',
    'transformer:quota-resume-error',
    'transformer:quota-resume-notification',
    'renderer:quota-resume',
  ]);
});

test('registerQuotaResume 在重载瞬间 modules.status 暂时失败时会重试并成功注册', async () => {
  const fake = createFakeClient('running');
  let calls = 0;
  fake.client.rpc = async (contract: { name: string }) => {
    if (contract.name === 'claude-accounts.quota-waits') return { waits: [] };
    calls += 1;
    if (calls < 3) throw new Error('reloading');
    return { modules: [{ id: 'usage.claudeAccounts', state: 'running' }] };
  };
  const dispose = registerQuotaResume(fake.client as never, { retryDelayMs: 5, maxAttempts: 5 });
  try {
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(calls, 3);
    assert.equal(fake.transformers.length, 3);
    assert.equal(fake.renderers.length, 1);
  } finally { dispose(); }
});

test('usage.claudeAccounts 未运行时不注册额度不足卡片转换器，避免与旧插件重复出卡', async () => {
  for (const state of ['off', 'error'] as const) {
    const fake = createFakeClient(state);
    const dispose = registerQuotaResume(fake.client as never);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(fake.transformers.length, 0);
    assert.equal(fake.renderers.length, 0);
    dispose();
  }
});

test('parseQuotaResetAt 正确解析带时区、跨日和夏令时的重置时间，非目标文案返回 null', () => {
  // 冬令时 EST (UTC-5)：2026-11-30 01:43:52 EST -> 同日 02:50:00 EST = 07:50:00Z
  assert.equal(
    parseQuotaResetAt("You've hit your 5-hour limit · resets 2:50am (America/New_York)", Date.parse('2026-11-30T06:43:52Z')),
    Date.parse('2026-11-30T07:50:00Z'),
  );
  // 跨日：2026-11-30 23:30 EST (2026-12-01T04:30:00Z) -> 次日 02:50:00 EST = 2026-12-01T07:50:00Z
  assert.equal(
    parseQuotaResetAt("You've hit your 5-hour limit · resets 2:50am (America/New_York)", Date.parse('2026-12-01T04:30:00Z')),
    Date.parse('2026-12-01T07:50:00Z'),
  );
  // 夏令时 EDT (UTC-4)：2026-07-15 01:00 EDT (05:00Z) -> 同日 02:50:00 EDT = 06:50:00Z
  assert.equal(
    parseQuotaResetAt("You've hit your 5-hour limit · resets 2:50am (America/New_York)", Date.parse('2026-07-15T05:00:00Z')),
    Date.parse('2026-07-15T06:50:00Z'),
  );
  // 整点下午、午夜 12am、正午 12pm、24 小时制
  assert.equal(
    parseQuotaResetAt("You've hit your limit · resets 3pm (Asia/Shanghai)", Date.parse('2026-11-30T04:00:00Z')),
    Date.parse('2026-11-30T07:00:00Z'),
  );
  assert.equal(
    parseQuotaResetAt("You've hit your session limit · resets 12am (UTC)", Date.parse('2026-11-30T22:00:00Z')),
    Date.parse('2026-12-01T00:00:00Z'),
  );
  assert.equal(
    parseQuotaResetAt("You've hit your session limit · resets 12:15pm (UTC)", Date.parse('2026-11-30T10:00:00Z')),
    Date.parse('2026-11-30T12:15:00Z'),
  );
  assert.equal(
    parseQuotaResetAt("You've hit your session limit · resets 14:30 (UTC)", Date.parse('2026-11-30T10:00:00Z')),
    Date.parse('2026-11-30T14:30:00Z'),
  );
  // 无法解析、周额度日期或非法时区返回 null
  assert.equal(parseQuotaResetAt("You've hit your 5-hour limit", Date.parse('2026-11-30T06:43:52Z')), null);
  assert.equal(parseQuotaResetAt("You've hit your weekly limit · resets Mon 3pm", Date.parse('2026-11-30T06:43:52Z')), null);
  assert.equal(parseQuotaResetAt("You've hit your 5-hour limit · resets 2:50am (Not/A_Zone)", Date.parse('2026-11-30T06:43:52Z')), null);
  assert.equal(transformQuotaText('普通报错信息', 'complete'), undefined);
});
