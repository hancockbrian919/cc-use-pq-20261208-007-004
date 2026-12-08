import {promises as fs} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {validateManifest} from '../build/artifacts.js';
import {validateScenarios} from '../lab/scenarios.js';
import {summarizeResources} from '../lab/measurements.js';
import {validateChunkBoundaries, expectedFirstPhases} from '../lab/boundaries.js';
import {validateCoverage} from '../lab/coverage.js';
import {generateOrders, mediaSchedule, acceptancePlan} from '../market/catalog.js';
import {evaluateBuild, compareReleases, validateBudgets} from './budgets.js';

function assertEqual(actual, expected, message) {
  if (!isDeepStrictEqual(actual, expected)) {
    throw new Error(message);
  }
}

function checkMeasurement(measurement, scenario, manifest) {
  const phaseIds = scenario.steps.map(step => step.id);
  validateCoverage(measurement.coverage, manifest, phaseIds);
  const data = measurement.observed;
  if (!data || !data.initial || !data.steps || typeof data.steps !== 'object') {
    throw new Error('incomplete browser observations');
  }
  if (!Number.isInteger(data.initial.count) ||
      data.initial.count < data.initial.ids.length ||
      data.initial.ids.length !== Math.min(data.initial.count, 30) ||
      data.initial.count > scenario.orderCount ||
      new Set(data.initial.ids).size !== data.initial.ids.length) {
    throw new Error('inconsistent browser order count');
  }
  const orders = generateOrders(scenario.orderCount);
  const byId = new Map(orders.map(order => [order.id, order]));
  const comparisonIds = [];
  for (const step of scenario.steps) {
    const evidence = data.steps[step.id];
    if (!evidence) throw new Error('missing observation for step ' + step.id);
    if (step.type === 'filter') {
      if (!Number.isInteger(evidence.count) || evidence.count < evidence.ids.length ||
          evidence.ids.length !== Math.min(evidence.count, 30) ||
          new Set(evidence.ids).size !== evidence.ids.length) {
        throw new Error('inconsistent filter observation at ' + step.id);
      }
    } else if (step.type === 'detail') {
      const order = byId.get(evidence.id);
      if (!order || order.sector !== step.sector ||
          evidence.sector !== step.sector || evidence.orderSector !== order.sector) {
        throw new Error('detail sector is not confirmed by the current order');
      }
      const expectedRows = step.sector === 'culture'
        ? mediaSchedule(order).length : acceptancePlan(order).length;
      if (evidence.sectorRows !== expectedRows) {
        throw new Error('sector tooling row count mismatch at ' + step.id);
      }
      if (evidence.selected) {
        if (evidence.selected !== evidence.id) throw new Error('invalid detail selection');
        comparisonIds.push(evidence.selected);
      }
    } else if (step.type === 'compare') {
      assertEqual(evidence.comparisonIds, comparisonIds, 'comparison observation mismatch');
    }
  }
  assertEqual(data.comparisonIds ?? [], comparisonIds, 'stored comparison ids mismatch');
  if (!Array.isArray(measurement.resources) || !Array.isArray(measurement.history)) {
    throw new Error('resource evidence missing');
  }
  for (const resource of measurement.resources) {
    if (resource.kind === 'script') {
      const asset = manifest.assets[resource.name];
      if (asset?.type !== 'script' || asset.bytes !== resource.decodedBytes) {
        throw new Error('resource does not match build asset');
      }
    }
    for (const field of ['transferBytes', 'encodedBytes', 'decodedBytes', 'durationMs', 'startMs']) {
      if (!Number.isFinite(resource[field]) || resource[field] < 0) {
        throw new Error('invalid resource ' + field);
      }
    }
    if (resource.cached !== (resource.transferBytes === 0 && resource.encodedBytes > 0)) {
      throw new Error('inconsistent cached resource');
    }
  }
  const phases = ['startup', ...phaseIds];
  const summary = summarizeResources(measurement.resources, phases);
  assertEqual(measurement.grouped, summary, 'resource totals do not match evidence');
  validateChunkBoundaries({
    manifest,
    resources: measurement.resources,
    history: measurement.history,
    scenario,
  });
  if (!measurement.transferPlan) throw new Error('missing transfer plan evidence');
  const firstPhase = expectedFirstPhases(manifest, scenario.steps);
  for (const [name, phase] of firstPhase) {
    const fetched = measurement.resources.some(resource => resource.name === name);
    if ((phase === null) === fetched) {
      throw new Error('chunk request boundary disagrees with transfer plan: ' + name);
    }
  }
  for (const request of measurement.history) {
    if (request.status !== 200 && request.status !== 204) {
      throw new Error('unsuccessful HTTP request in measurement');
    }
  }
}

export async function readReport(filename) {
  const report = JSON.parse(await fs.readFile(filename, 'utf8'));
  verifyReport(report);
  return report;
}

export function verifyReport(report) {
  if (report.schema !== 1 || !Array.isArray(report.results) ||
      !Array.isArray(report.evidence) || report.results.length !== report.evidence.length ||
      report.results.length < 1 || report.results.length > 2) {
    throw new Error('invalid report');
  }
  const results = [];
  const variants = new Set();
  for (let index = 0; index < report.results.length; index++) {
    const stored = report.results[index];
    const evidence = report.evidence[index];
    const manifest = validateManifest(evidence.manifest);
    if (variants.has(manifest.variant)) throw new Error('duplicate build variant');
    variants.add(manifest.variant);
    const scenarios = validateScenarios(stored.scenarios.map(item => item.scenario));
    for (const measurement of evidence.measurements) {
      const scenario = scenarios.find(item => item.name === measurement.scenario);
      if (!scenario) throw new Error('unknown evidence scenario');
      checkMeasurement(measurement, scenario, manifest);
    }
    const result = evaluateBuild(manifest, scenarios, evidence.measurements, stored.budgets);
    assertEqual(result, stored, 'stored budget results do not match evidence');
    results.push(result);
  }
  const comparison = results.length === 2 ? compareReleases(...results) : null;
  assertEqual(report.comparison, comparison, 'comparison does not match evidence');
  assertEqual(report.passed, results.every(item => item.passed), 'incorrect release verdict');
  return results;
}

export function reevaluateReport(report, budgets) {
  verifyReport(report);
  const limits = validateBudgets(budgets);
  const results = report.results.map((stored, index) => {
    const evidence = report.evidence[index];
    return evaluateBuild(evidence.manifest, stored.scenarios.map(item => item.scenario),
      evidence.measurements, limits);
  });
  return {
    ...report,
    results,
    comparison: results.length === 2 ? compareReleases(...results) : null,
    passed: results.every(result => result.passed),
  };
}
