import test from 'node:test';
import assert from 'node:assert/strict';
import { checkDependencies, describeDependencyProblems, layoutDependencies, waitedByMap } from '../shared/task-overview-graph.ts';
import { buildStageBar, nextLastStage, parseWorkspaceTitle } from '../shared/task-overview-stage.ts';
import { ODD_STAGES } from '../shared/task-overview.ts';

const t = (key: string, dependsOn: string[] = [], order = 0) => ({ key, dependsOn, order });

test('依赖检查：未知键、依赖自己、成环都被拒绝，环写出任务名称', () => {
  assert.deepEqual(checkDependencies([t('a'), t('b', ['a'])]), []);
  assert.deepEqual(checkDependencies([t('a', ['x'])]), [{ kind: 'unknown', ticket: 'a', missing: 'x' }]);
  assert.deepEqual(checkDependencies([t('a', ['a'])]), [{ kind: 'self', ticket: 'a' }]);
  const problems = checkDependencies([t('a', ['c'], 0), t('b', ['a'], 1), t('c', ['b'], 2), t('d', [], 3)]);
  assert.equal(problems.length, 1);
  assert.deepEqual(problems[0], { kind: 'cycle', cycle: ['a', 'c', 'b', 'a'] });
  const text = describeDependencyProblems(problems, key => ({ a: '后端', b: '前端', c: '联调' })[key] ?? key);
  assert.equal(text, '依赖成环（箭头表示依赖）：「后端」 → 「联调」 → 「前端」 → 「后端」');
});

test('分层：最长路径定层，无依赖任务进网格，层内按上游位置排序', () => {
  const result = layoutDependencies([
    t('research', [], 0), t('contract', ['research'], 1),
    t('fe', ['contract'], 2), t('be', ['contract'], 3), t('mig', ['contract'], 4),
    t('integ', ['be', 'fe', 'mig'], 5), t('env', ['mig'], 6),
    t('qa', ['integ'], 7), t('deploy', ['qa', 'research'], 8),
    t('perf', [], 9), t('copy', [], 10),
  ]);
  assert.deepEqual(result.layers, [['research'], ['contract'], ['fe', 'be', 'mig'], ['integ', 'env'], ['qa'], ['deploy']]);
  assert.deepEqual(result.free, ['perf', 'copy']);
  assert.equal(result.layerOf.get('deploy'), 5, '层号取最长路径');
  assert.equal(result.layerOf.has('perf'), false);
  assert.equal(result.positionOf.get('env'), 1, 'env 的上游 mig 在右侧，排在 integ 之后');
  assert.ok(result.edges.some(edge => edge.from === 'research' && edge.to === 'deploy'));
  assert.equal(result.edges.length, 11);
});

test('分层：只被依赖的根任务不进网格；有环时不死循环', () => {
  assert.deepEqual(layoutDependencies([t('a'), t('b', ['a'])]).layers, [['a'], ['b']]);
  const cyclic = layoutDependencies([t('a', ['b']), t('b', ['a'])]);
  assert.equal(cyclic.layers.flat().length, 2);
});

test('等待边：只计有效目标，被 2 个以上任务等待时可标金色', () => {
  const map = waitedByMap([{ key: 'q1', waitingOn: ['env', 'env'] }, { key: 'q2', waitingOn: ['env', 'missing', 'q2'] }], new Set(['q1', 'q2', 'env']));
  assert.deepEqual([...map.entries()], [['env', ['q1', 'q2']]]);
});

test('阶段词解析：格式同 set_stage.py，11 个阶段词', () => {
  assert.deepEqual(parseWorkspaceTitle('2643【开发中】比价页面'), { need: '2643', rawStage: '开发中', stage: '开发中', name: '比价页面' });
  assert.equal(parseWorkspaceTitle('2643【复盘意见实施】名称')?.stage, '复盘意见实施');
  assert.equal(parseWorkspaceTitle('2643【实现】名称')?.stage, null);
  assert.equal(parseWorkspaceTitle('比价页面'), null);
  assert.equal(parseWorkspaceTitle('#2643【开发中】比价页面'), null);
  assert.equal(parseWorkspaceTitle(null), null);
  for (const stage of ODD_STAGES) assert.equal(parseWorkspaceTitle(`1【${stage}】x`)?.stage, stage);
});

test('阶段条：当前阶段之前为完成，暂停时用上一个阶段定位，退回计数', () => {
  const base = { need: '2643', lastStage: null, rework: [], repoStages: {} };
  const bar = buildStageBar({ ...base, title: '2643【验证中】比价页面', rework: [{ from: '验证中', to: '开发中', note: '退回', at: 'x', by: 'm' }] });
  assert.equal(bar.items.length, 10);
  assert.deepEqual(bar.items.slice(0, 5).map(item => item.state), ['done', 'done', 'done', 'active', 'pending']);
  assert.equal(bar.items[3]!.rework, 1);
  assert.equal(bar.current, '验证中');
  const paused = buildStageBar({ ...base, title: '2643【暂停】比价页面', lastStage: '开发中' });
  assert.equal(paused.paused, true);
  assert.deepEqual(paused.items.slice(0, 4).map(item => item.state), ['done', 'done', 'pending', 'pending']);
  const finished = buildStageBar({ ...base, title: '2643【已完成】比价页面' });
  assert.equal(finished.items.every(item => item.state === 'done'), true);
  assert.match(buildStageBar({ ...base, title: '2644【开发中】x' }).problem ?? '', /不一致/);
  assert.match(buildStageBar({ ...base, title: '随便的名字' }).problem ?? '', /格式/);
  const repos = buildStageBar({ ...base, title: '2643【开发中】x', repoStages: { harness: { test: { status: 'active', at: 'x' }, build: { status: 'done', at: 'x' } } } });
  assert.deepEqual(repos.repos, [{ repo: 'harness', phases: [{ phase: 'build', status: 'done' }, { phase: 'test', status: 'active' }] }]);
  assert.equal(nextLastStage('暂停', '开发中'), '开发中');
  assert.equal(nextLastStage('验证中', '开发中'), '验证中');
});
