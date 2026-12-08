import {test} from 'node:test';
import assert from 'node:assert/strict';
import {rangeUsage, countRanges, mergeRanges, validateCoverage} from '../src/lab/coverage.js';
import {marksToDurations, phaseOf, classifyResources, summarizeResources,
  summarizeLongTasks} from '../src/lab/measurements.js';
import {validateChunkBoundaries, expectedFirstPhases, transferPlan} from '../src/lab/boundaries.js';
import {percentile, validateBudgets, aggregateScenario, compareReleases} from '../src/release/budgets.js';

const chunkPlan = {
  initialScripts: ['entry.js'],
  sharedScripts: ['shared.js'],
  sectorScripts: {culture: ['culture.js'], industry: ['industry.js']},
};
const manifest = {
  id: 'sample',
  variant: 'split',
  entry: 'entry.js',
  chunkPlan,
  assets: {
    'entry.js': {type: 'script', bytes: 100, gzipBytes: 28, imports: [
      {name: 'shared.js', kind: 'dynamic-import'},
      {name: 'culture.js', kind: 'dynamic-import'},
      {name: 'industry.js', kind: 'dynamic-import'},
    ]},
    'shared.js': {type: 'script', bytes: 50, gzipBytes: 22, imports: []},
    'culture.js': {type: 'script', bytes: 60, gzipBytes: 18, imports: [
      {name: 'shared.js', kind: 'import-statement'}]},
    'industry.js': {type: 'script', bytes: 70, gzipBytes: 19, imports: [
      {name: 'shared.js', kind: 'import-statement'}]},
  },
};
const steps = [
  {id: 'filter-culture', type: 'filter', sector: 'culture'},
  {id: 'detail-culture', type: 'detail', sector: 'culture', select: false},
  {id: 'filter-industry', type: 'filter', sector: 'industry'},
  {id: 'detail-industry', type: 'detail', sector: 'industry', select: false},
];
const boundaries = [
  {phase: 'filter-culture', at: 12, type: 'filter'},
  {phase: 'detail-culture', at: 20, type: 'detail'},
  {phase: 'filter-industry', at: 40, type: 'filter'},
  {phase: 'detail-industry', at: 50, type: 'detail'},
];
const phases = ['startup', ...steps.map(step => step.id)];
const origin = 'http://127.0.0.1:1234';

function resource(name, start, decoded, transfer = 25, encoded = 20) {
  return {name: origin + '/' + name, startTime: start, duration: 8,
    transferSize: transfer, encodedBodySize: encoded, decodedBodySize: decoded};
}

function scriptResource(name, start) {
  const asset = manifest.assets[name];
  return resource(name, start, asset.bytes, asset.gzipBytes, asset.gzipBytes);
}

test('mark durations and phase thresholds use request start rather than completion', () => {
  const marks = [
    {name: 'market-ready', startTime: 10},
    {name: 'filter-culture-start', startTime: 12},
    {name: 'filter-culture-ready', startTime: 19},
    {name: 'detail-culture-start', startTime: 20},
    {name: 'detail-culture-ready', startTime: 30},
    {name: 'filter-industry-start', startTime: 40},
    {name: 'filter-industry-ready', startTime: 42},
    {name: 'detail-industry-start', startTime: 50},
    {name: 'detail-industry-ready', startTime: 55},
  ];
  const calculated = marksToDurations(marks, steps);
  assert.deepEqual(calculated.durations, {
    startup: 10, 'filter-culture': 7, 'detail-culture': 10,
    'filter-industry': 2, 'detail-industry': 5,
  });
  assert.deepEqual(calculated.boundaries, boundaries);
  assert.equal(phaseOf(0, boundaries), 'startup');
  assert.equal(phaseOf(12, boundaries), 'filter-culture');
  assert.equal(phaseOf(19.99, boundaries), 'filter-culture');
  assert.equal(phaseOf(20, boundaries), 'detail-culture');
  assert.throws(() => marksToDurations(marks.slice(0, 4), steps), /missing/);
  assert.throws(() => marksToDurations(marks.slice(0, 2), [steps[0]]), /missing/);
  assert.throws(() => marksToDurations([{name: 'market-ready', startTime: -1}], []), /invalid/);
});

test('resource totals distinguish actual eager and deferred scripts from data and cache', () => {
  const records = classifyResources([
    resource('api/orders', 4, 3000),
    scriptResource('entry.js', 2),
    scriptResource('shared.js', 21),
    scriptResource('culture.js', 22),
    resource('api/orders/OP-1', 23, 30),
  ], origin, manifest, boundaries);
  assert.deepEqual(records.map(item => item.name),
    ['entry.js', 'api/orders', 'shared.js', 'culture.js', 'api/orders/OP-1']);
  const groups = summarizeResources(records, phases);
  assert.equal(groups.startup.requests, 2);
  assert.deepEqual(groups.startup.scripts, ['entry.js']);
  assert.equal(groups['detail-culture'].scripts.length, 2);
  assert.equal(groups['detail-culture'].dataTransferBytes, 25);
  assert.equal(groups['filter-culture'].requests, 0);
  assert.equal(groups.compare?.requests, undefined);
  assert.throws(() => classifyResources([resource('entry.js', 1, 99, 28, 28)],
    origin, manifest, boundaries), /length mismatch/);
  assert.throws(() => classifyResources([{...scriptResource('entry.js'), transferSize: -1}],
    origin, manifest, boundaries), /invalid/);
  assert.throws(() => classifyResources([{...scriptResource('entry.js'), name: 'http://other/entry.js'}],
    origin, manifest, boundaries), /external/);
});

test('chunk boundary validation proves on-demand ownership instead of counting files', () => {
  const resources = classifyResources([
    scriptResource('entry.js', 2),
    scriptResource('shared.js', 21),
    scriptResource('culture.js', 22),
    scriptResource('industry.js', 51),
  ], origin, manifest, boundaries);
  const history = [
    {path: '/entry.js', status: 200}, {path: '/shared.js', status: 200},
    {path: '/culture.js', status: 200}, {path: '/industry.js', status: 200},
    {path: '/api/orders/OP-1', status: 200}, {path: '/api/orders/OP-2', status: 200},
  ];
  const scenario = {steps};
  validateChunkBoundaries({manifest, resources, history, scenario});
  const first = expectedFirstPhases(manifest, steps);
  assert.equal(first.get('shared.js'), 'detail-culture');
  assert.equal(first.get('culture.js'), 'detail-culture');
  assert.equal(first.get('industry.js'), 'detail-industry');
  // 只访问文旅：数字化专属块既不在资源里，也不在 HTTP 历史里。
  const cultureOnlySteps = steps.slice(0, 2);
  const cultureResources = resources.filter(item => !item.name.includes('industry'));
  const cultureHistory = history.filter(item =>
    !item.path.includes('industry') && item.path !== '/api/orders/OP-2');
  validateChunkBoundaries({
    manifest,
    resources: cultureResources,
    history: cultureHistory,
    scenario: {steps: cultureOnlySteps},
  });
  assert.throws(() => validateChunkBoundaries({
    manifest,
    resources: cultureResources,
    history: [...cultureHistory, {path: '/industry.js', status: 200}],
    scenario: {steps: cultureOnlySteps},
  }), /HTTP history/);
  // 首屏提前拉取行业块必须失败。
  const premature = classifyResources([
    scriptResource('entry.js', 2), scriptResource('culture.js', 3),
  ], origin, manifest, boundaries);
  assert.throws(() => validateChunkBoundaries({
    manifest,
    resources: premature,
    history: [{path: '/entry.js', status: 200}, {path: '/culture.js', status: 200}],
    scenario: {steps: cultureOnlySteps},
  }), /startup script boundary/);
  // 重复传输共享块必须失败（公共能力只能传一次）。
  const duplicated = [...resources, {...resources.find(item => item.name === 'shared.js')}];
  assert.throws(() => validateChunkBoundaries({
    manifest,
    resources: duplicated,
    history,
    scenario,
  }), /transferred more than once/);
  // gzip 字节与产物不符必须失败，杜绝用文件数量冒充按需加载。
  const wrongSize = resources.map(item =>
    item.name === 'culture.js' ? {...item, encodedBytes: 1} : item);
  assert.throws(() => validateChunkBoundaries({
    manifest,
    resources: wrongSize,
    history,
    scenario,
  }), /transfer bytes do not match/);
});

test('transfer plan separates first industry detail and cross-industry increment budgets', () => {
  const resources = classifyResources([
    scriptResource('entry.js', 2),
    scriptResource('shared.js', 21),
    scriptResource('culture.js', 22),
    scriptResource('industry.js', 51),
  ], origin, manifest, boundaries);
  const plan = transferPlan(manifest, resources, {steps});
  assert.equal(plan.startupScriptTransferBytes, 28);
  assert.equal(plan.firstDetailTransferBytes, 22 + 18);
  assert.equal(plan.crossIndustryIncrementBytes, 19);
  assert.equal(plan.sharedTransferBytes, 22);
  assert.deepEqual(plan.sectorTransferBytes, {culture: 18, industry: 19});
  assert.deepEqual(plan.sectorsVisited, ['culture', 'industry']);
  const single = transferPlan(manifest,
    resources.filter(item => item.name !== 'industry.js'), {steps: steps.slice(0, 2)});
  assert.equal(single.crossIndustryIncrementBytes, 0);
  assert.equal(single.firstDetailTransferBytes, 22 + 18);
});

test('comparison step may load only shared scripts and never sector toolchains', () => {
  const compareSteps = [
    {id: 'filter-culture', type: 'filter', sector: 'culture'},
    {id: 'detail-culture', type: 'detail', sector: 'culture', select: false},
    {id: 'compare', type: 'compare'},
  ];
  const compareBoundaries = [
    {phase: 'filter-culture', at: 12, type: 'filter'},
    {phase: 'detail-culture', at: 20, type: 'detail'},
    {phase: 'compare', at: 40, type: 'compare'},
  ];
  const resources = classifyResources([
    scriptResource('entry.js', 2),
    scriptResource('shared.js', 21),
    scriptResource('culture.js', 22),
  ], origin, manifest, compareBoundaries);
  validateChunkBoundaries({
    manifest,
    resources,
    history: [
      {path: '/entry.js', status: 200}, {path: '/shared.js', status: 200},
      {path: '/culture.js', status: 200}, {path: '/api/orders/OP-1', status: 200},
    ],
    scenario: {steps: compareSteps},
  });
  const plan = expectedFirstPhases(manifest, compareSteps);
  assert.equal(plan.get('shared.js'), 'detail-culture');
  assert.equal(plan.get('industry.js'), null);
});

test('long task statistics count blocking duration within assigned step', () => {
  const totals = summarizeLongTasks([
    {startTime: 0, duration: 50},
    {startTime: 5, duration: 81},
    {startTime: 13, duration: 120},
    {startTime: 29, duration: 52},
  ], boundaries, phases);
  assert.deepEqual(totals.startup, {count: 2, blockingMs: 31, maxMs: 81});
  assert.deepEqual(totals['filter-culture'], {count: 1, blockingMs: 70, maxMs: 120});
  assert.deepEqual(totals['detail-culture'], {count: 1, blockingMs: 2, maxMs: 52});
  assert.deepEqual(totals['detail-industry'], {count: 0, blockingMs: 0, maxMs: 0});
  assert.throws(() => summarizeLongTasks([{startTime: 1, duration: -1}], boundaries, phases), /invalid/);
});

test('coverage excludes unexecuted inner ranges and counts overlapping phases once', () => {
  const functions = [{ranges: [
    {startOffset: 0, endOffset: 100, count: 1},
    {startOffset: 20, endOffset: 70, count: 0},
    {startOffset: 30, endOffset: 40, count: 1},
  ]}];
  const used = rangeUsage(functions, 100);
  assert.deepEqual(used, [{start: 0, end: 20}, {start: 30, end: 40}, {start: 70, end: 100}]);
  assert.equal(countRanges(used), 60);
  const merged = mergeRanges(used, [{start: 10, end: 80}]);
  assert.deepEqual(merged, [{start: 0, end: 100}]);
  assert.equal(countRanges(merged), 100);
  assert.deepEqual(rangeUsage([], 0), []);
  assert.throws(() => rangeUsage([{ranges: [{startOffset: 0, endOffset: 101, count: 1}]}], 100), /invalid/);
});

test('coverage evidence rejects shrinking and missing cumulative scripts', () => {
  const first = {
    phase: 'startup', scripts: [],
    cumulative: [{name: 'entry.js', sourceCodeUnits: 99, used: 55}],
  };
  const second = {
    phase: 'filter-culture', scripts: [],
    cumulative: [{name: 'entry.js', sourceCodeUnits: 99, used: 80}],
  };
  validateCoverage([first, second], manifest, ['filter-culture']);
  assert.throws(() => validateCoverage([first, {...second, cumulative: []}],
    manifest, ['filter-culture']), /lost previous/);
  assert.throws(() => validateCoverage([first, {...second, cumulative: [
    {name: 'entry.js', sourceCodeUnits: 99, used: 54},
  ]}], manifest, ['filter-culture']), /decreased/);
  assert.throws(() => validateCoverage([first], manifest, ['filter-culture']), /missing coverage/);
  assert.throws(() => validateCoverage([{...first, cumulative: [
    {name: 'entry.js', sourceCodeUnits: 99, used: 120},
  ]}], manifest, []), /invalid/);
});

function measurement(sample, time, plan) {
  return {
    buildId: 'sample', scenario: 'cold', sample, browserVersion: '140',
    durations: {startup: time, filter: 12},
    navigation: {transferBytes: 300},
    grouped: {startup: {transferBytes: 500}},
    transferPlan: plan ?? {
      firstDetailTransferBytes: 0, crossIndustryIncrementBytes: 0,
      sectorsVisited: [],
    },
    longTasks: {startup: {blockingMs: 20}, filter: {blockingMs: 11}},
  };
}

test('sample aggregation requires exact population, checks p90 and separates action budgets', () => {
  const scenario = {name: 'cold', samples: 3, actions: ['filter'],
    steps: [{id: 'filter', type: 'filter', sector: 'culture'}]};
  const budgets = validateBudgets({startupMs: 100, blockingMs: 31});
  const samples = [measurement(1, 80), measurement(2, 110), measurement(3, 70)];
  const result = aggregateScenario(scenario, samples, 'sample', budgets);
  assert.equal(result.metrics.startupMs.median, 80);
  assert.equal(result.metrics.startupMs.p90, 110);
  assert.equal(result.metrics.blockingMs.p90, 31);
  assert.equal(result.metrics.startupTransferBytes.p90, 800);
  assert.equal(result.metrics.detailMs, undefined);
  assert.equal(result.transferEvidence.length, 3);
  assert.throws(() => aggregateScenario(scenario, samples.slice(1), 'sample', budgets), /incomplete/);
  assert.throws(() => aggregateScenario(scenario, [samples[0], samples[0], samples[2]],
    'sample', budgets), /identity/);
  assert.throws(() => aggregateScenario(scenario, samples, 'other', budgets), /identity/);
  assert.throws(() => aggregateScenario(scenario, [...samples.slice(0, 2),
    {...samples[2], browserVersion: 'other'}], 'sample', budgets), /mixed browser/);
  assert.throws(() => validateBudgets({bad: 12}), /invalid/);
  assert.throws(() => validateBudgets({startupMs: -1}), /invalid/);
  assert.throws(() => percentile([], 0.9), /invalid/);
  assert.throws(() => percentile([2, -1], 0.9), /invalid/);
  assert.equal(percentile([90, 5, 8, 12, 10], 0.5), 10);
});

test('cross-industry aggregation sums detail durations and only budgets observed increments', () => {
  const scenario = {
    name: 'cross', samples: 2,
    steps: [
      {id: 'd1', type: 'detail', sector: 'culture'},
      {id: 'd2', type: 'detail', sector: 'industry'},
    ],
  };
  const make = (sample, one, two, increment) => ({
    buildId: 'sample', scenario: 'cross', sample, browserVersion: '140',
    durations: {startup: 40, d1: one, d2: two},
    navigation: {transferBytes: 100},
    grouped: {startup: {transferBytes: 200}},
    transferPlan: {
      firstDetailTransferBytes: 300, crossIndustryIncrementBytes: increment,
      sectorsVisited: ['culture', 'industry'],
    },
    longTasks: {},
  });
  const budgets = validateBudgets();
  const result = aggregateScenario(scenario,
    [make(1, 30, 40, 50), make(2, 60, 20, 70)], 'sample', budgets);
  assert.equal(result.metrics.detailMs.p90, 80);
  assert.equal(result.metrics.crossIndustryIncrementBytes.p90, 70);
});

test('release comparison rejects different workloads and browser versions', () => {
  const scenario = {name: 'cold', samples: 1, actions: ['filter'],
    steps: [{id: 'filter', type: 'filter', sector: 'culture'}]};
  const budgets = validateBudgets();
  const base = aggregateScenario(scenario, [measurement(1, 100)], 'sample', budgets);
  const candidate = aggregateScenario(scenario, [measurement(1, 90)], 'sample', budgets);
  const left = {build: {id: 'a', initialGzipBytes: 20, totalScriptBytes: 100}, scenarios: [base]};
  const right = {build: {id: 'b', initialGzipBytes: 12, totalScriptBytes: 120}, scenarios: [candidate]};
  const diff = compareReleases(left, right);
  assert.equal(diff.initialGzipDelta, -8);
  assert.equal(diff.totalScriptDelta, 20);
  assert.equal(diff.differences[0].p90Delta.startupMs, -10);
  assert.throws(() => compareReleases(left, {...right, scenarios: []}), /incomparable/);
  assert.throws(() => compareReleases(left, {...right,
    scenarios: [{...candidate, browserVersion: 'new'}]}), /incomparable/);
});
