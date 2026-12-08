import {buildSummary} from '../build/artifacts.js';

export const defaultBudgets = {
  initialGzipBytes: 16000,
  totalScriptBytes: 60000,
  startupMs: 5500,
  filterMs: 700,
  detailMs: 3000,
  compareMs: 1200,
  startupTransferBytes: 700000,
  firstDetailTransferBytes: 40000,
  crossIndustryIncrementBytes: 25000,
  blockingMs: 700,
};

const units = {
  initialGzipBytes: 'bytes',
  totalScriptBytes: 'bytes',
  startupMs: 'ms',
  filterMs: 'ms',
  detailMs: 'ms',
  compareMs: 'ms',
  startupTransferBytes: 'bytes',
  firstDetailTransferBytes: 'bytes',
  crossIndustryIncrementBytes: 'bytes',
  blockingMs: 'ms',
};

export function validateBudgets(input = {}) {
  const budgets = {...defaultBudgets, ...input};
  for (const [key, value] of Object.entries(budgets)) {
    if (!Object.hasOwn(units, key) || !Number.isFinite(value) || value < 0) {
      throw new Error('invalid budget ' + key);
    }
  }
  return budgets;
}

export function percentile(values, fraction) {
  if (!values.length || fraction <= 0 || fraction > 1 ||
      values.some(value => !Number.isFinite(value) || value < 0)) {
    throw new Error('invalid percentile input');
  }
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(values.length * fraction) - 1];
}

function summarize(values) {
  return {
    count: values.length,
    min: Math.min(...values),
    median: percentile(values, 0.5),
    p90: percentile(values, 0.9),
    max: Math.max(...values),
  };
}

function check(key, actual, budgets) {
  const limit = budgets[key];
  return {
    metric: key,
    unit: units[key],
    actual,
    limit,
    passed: actual <= limit,
    excess: Math.max(0, actual - limit),
  };
}

function stepIds(scenario, type) {
  return scenario.steps.filter(step => step.type === type).map(step => step.id);
}

// 同类步骤取每个样本的耗时合计，再跨样本取分位，保证多行业工况仍有统一预算。
function typeDurations(measurements, scenario, type) {
  const ids = stepIds(scenario, type);
  return measurements.map(measurement =>
    ids.reduce((sum, id) => sum + measurement.durations[id], 0));
}

export function aggregateScenario(scenario, measurements, buildId, budgets) {
  const seen = new Set();
  let version;
  for (const measurement of measurements) {
    if (measurement.buildId !== buildId || measurement.scenario !== scenario.name ||
        !Number.isInteger(measurement.sample) || measurement.sample < 1 ||
        measurement.sample > scenario.samples || seen.has(measurement.sample)) {
      throw new Error('sample identity mismatch');
    }
    seen.add(measurement.sample);
    if (version && version !== measurement.browserVersion) throw new Error('mixed browser versions');
    version = measurement.browserVersion;
    const actions = Object.keys(measurement.durations);
    if (JSON.stringify(actions) !== JSON.stringify(['startup', ...scenario.steps.map(step => step.id)])) {
      throw new Error('sample actions mismatch');
    }
  }
  if (seen.size !== scenario.samples) throw new Error('incomplete sample population');
  const metrics = {
    startupMs: summarize(measurements.map(item => item.durations.startup)),
    filterMs: summarize(typeDurations(measurements, scenario, 'filter')),
  };
  const detailIds = stepIds(scenario, 'detail');
  if (detailIds.length) metrics.detailMs = summarize(typeDurations(measurements, scenario, 'detail'));
  const compareIds = stepIds(scenario, 'compare');
  if (compareIds.length) metrics.compareMs = summarize(typeDurations(measurements, scenario, 'compare'));
  metrics.startupTransferBytes = summarize(measurements.map(item =>
    item.navigation.transferBytes + item.grouped.startup.transferBytes));
  const transfer = measurements.map(item => item.transferPlan);
  metrics.firstDetailTransferBytes = summarize(transfer.map(item => item.firstDetailTransferBytes));
  const crossIndustry = transfer.filter(item => item.crossIndustryIncrementBytes > 0)
    .map(item => item.crossIndustryIncrementBytes);
  if (crossIndustry.length) {
    metrics.crossIndustryIncrementBytes = summarize(crossIndustry);
  }
  metrics.blockingMs = summarize(measurements.map(item => Object.values(item.longTasks)
    .reduce((sum, phase) => sum + phase.blockingMs, 0)));
  const checks = Object.entries(metrics).map(([key, summary]) => check(key, summary.p90, budgets));
  const transferEvidence = measurements.map(item => ({
    sample: item.sample,
    sectorsVisited: item.transferPlan.sectorsVisited,
    startupScriptTransferBytes: item.transferPlan.startupScriptTransferBytes,
    firstDetailTransferBytes: item.transferPlan.firstDetailTransferBytes,
    crossIndustryIncrementBytes: item.transferPlan.crossIndustryIncrementBytes,
    sectorTransferBytes: item.transferPlan.sectorTransferBytes,
    sharedTransferBytes: item.transferPlan.sharedTransferBytes,
  }));
  return {
    scenario,
    browserVersion: version,
    metrics,
    checks,
    transferEvidence,
    passed: checks.every(result => result.passed),
  };
}

export function evaluateBuild(manifest, scenarios, measurements, input) {
  const budgets = validateBudgets(input);
  const build = buildSummary(manifest);
  const assetChecks = [
    check('initialGzipBytes', build.initialGzipBytes, budgets),
    check('totalScriptBytes', build.totalScriptBytes, budgets),
  ];
  const names = new Set(scenarios.map(scenario => scenario.name));
  if (measurements.some(item => !names.has(item.scenario))) throw new Error('unexpected scenario');
  const summaries = scenarios.map(scenario => aggregateScenario(
    scenario,
    measurements.filter(item => item.scenario === scenario.name),
    manifest.id,
    budgets,
  ));
  return {
    build,
    budgets,
    assetChecks,
    scenarios: summaries,
    passed: assetChecks.every(item => item.passed) && summaries.every(item => item.passed),
  };
}

export function compareReleases(left, right) {
  if (left.scenarios.length !== right.scenarios.length) {
    throw new Error('incomparable scenario sets');
  }
  const differences = left.scenarios.map((baseline, index) => {
    const candidate = right.scenarios[index];
    if (JSON.stringify(baseline.scenario) !== JSON.stringify(candidate.scenario) ||
        baseline.browserVersion !== candidate.browserVersion) {
      throw new Error('incomparable scenario or browser');
    }
    const metrics = {};
    for (const [key, summary] of Object.entries(baseline.metrics)) {
      metrics[key] = candidate.metrics[key].p90 - summary.p90;
    }
    return {name: baseline.scenario.name, p90Delta: metrics};
  });
  return {
    baseline: left.build.id,
    candidate: right.build.id,
    initialGzipDelta: right.build.initialGzipBytes - left.build.initialGzipBytes,
    totalScriptDelta: right.build.totalScriptBytes - left.build.totalScriptBytes,
    differences,
  };
}
