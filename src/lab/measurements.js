import {chunkRole} from '../build/artifacts.js';
import {transferPlan, validateChunkBoundaries} from './boundaries.js';

function nonnegative(value, label) {
  if (!Number.isFinite(value) || value < 0) throw new Error('invalid metric ' + label);
  return value;
}

export function phaseOf(startTime, boundaries) {
  let phase = 'startup';
  for (const item of boundaries) {
    if (startTime < item.at) break;
    phase = item.phase;
  }
  return phase;
}

export function classifyResources(raw, origin, manifest, boundaries) {
  const records = [];
  for (const entry of raw) {
    const url = new URL(entry.name);
    if (url.origin !== origin) throw new Error('ineligible external resource');
    const name = url.pathname.replace(/^\//, '');
    const asset = manifest.assets[name];
    const kind = asset?.type ?? (name.startsWith('api/orders') ? 'data' : 'other');
    const record = {
      name,
      kind,
      phase: phaseOf(nonnegative(entry.startTime, 'startTime'), boundaries),
      startMs: entry.startTime,
      durationMs: nonnegative(entry.duration, 'duration'),
      transferBytes: nonnegative(entry.transferSize, 'transferSize'),
      encodedBytes: nonnegative(entry.encodedBodySize, 'encodedBodySize'),
      decodedBytes: nonnegative(entry.decodedBodySize, 'decodedBodySize'),
      cached: entry.transferSize === 0 && entry.encodedBodySize > 0,
    };
    if (kind === 'script') {
      const role = chunkRole(manifest, name);
      record.role = role.role;
      if (role.sector) record.sector = role.sector;
    }
    if (asset && record.decodedBytes !== asset.bytes) {
      throw new Error('browser asset length mismatch: ' + name);
    }
    records.push(record);
  }
  return records.sort((a, b) => a.startMs - b.startMs);
}

export function summarizeResources(resources, phases) {
  const result = Object.fromEntries(phases.map(phase => [phase, {
    requests: 0,
    scriptDecodedBytes: 0,
    scriptTransferBytes: 0,
    transferBytes: 0,
    dataTransferBytes: 0,
    cacheHits: 0,
    scripts: [],
  }]));
  for (const resource of resources) {
    const group = result[resource.phase];
    if (!group) throw new Error('unknown resource phase');
    ++group.requests;
    group.transferBytes += resource.transferBytes;
    if (resource.cached) ++group.cacheHits;
    if (resource.kind === 'script') {
      group.scriptTransferBytes += resource.transferBytes;
      group.scriptDecodedBytes += resource.decodedBytes;
      group.scripts.push(resource.name);
    } else if (resource.kind === 'data') {
      group.dataTransferBytes += resource.transferBytes;
    }
  }
  return result;
}

export function marksToDurations(entries, steps) {
  const get = name => {
    const entry = entries.find(item => item.name === name);
    if (!entry) throw new Error('missing browser mark ' + name);
    return nonnegative(entry.startTime, name);
  };
  const ready = get('market-ready');
  const durations = {startup: ready};
  const boundaries = [];
  let previous = ready;
  for (const step of steps) {
    const start = get(step.id + '-start');
    const finish = get(step.id + '-ready');
    if (finish < start || start < previous) {
      throw new Error('nonsequential browser step ' + step.id);
    }
    durations[step.id] = finish - start;
    boundaries.push({phase: step.id, at: start, type: step.type});
    previous = finish;
  }
  return {durations, boundaries};
}

export function summarizeLongTasks(entries, boundaries, phases) {
  const result = Object.fromEntries(phases.map(phase => [phase, {count: 0, blockingMs: 0, maxMs: 0}]));
  for (const entry of entries) {
    const phase = phaseOf(entry.startTime, boundaries);
    const duration = nonnegative(entry.duration, 'longTask.duration');
    const group = result[phase];
    group.count++;
    group.blockingMs += Math.max(0, duration - 50);
    group.maxMs = Math.max(group.maxMs, duration);
  }
  return result;
}

export function buildMeasurement({raw, manifest, origin, scenario, sample, browserVersion, history, observed, coverage}) {
  const phases = ['startup', ...scenario.steps.map(step => step.id)];
  const {durations, boundaries} = marksToDurations(raw.marks, scenario.steps);
  const resources = classifyResources(raw.resources, origin, manifest, boundaries);
  const grouped = summarizeResources(resources, phases);
  validateChunkBoundaries({
    manifest, resources, history, scenario,
  });
  const plan = transferPlan(manifest, resources, scenario);
  return {
    schema: 1,
    buildId: manifest.id,
    variant: manifest.variant,
    scenario: scenario.name,
    sample,
    browserVersion,
    durations,
    resources,
    grouped,
    transferPlan: plan,
    longTasks: summarizeLongTasks(raw.longTasks, boundaries, phases),
    observed,
    coverage,
    navigation: {
      domContentLoaded: nonnegative(raw.navigation.domContentLoadedEventEnd, 'DOMContentLoaded'),
      responseEnd: nonnegative(raw.navigation.responseEnd, 'responseEnd'),
      transferBytes: nonnegative(raw.navigation.transferSize, 'navigation transferSize'),
    },
    history: history.map(record => ({
      path: record.path,
      method: record.method,
      status: record.status,
      bytes: record.bytes,
      elapsedMs: record.finishedMs === null ? null : record.finishedMs - record.startedMs,
    })),
  };
}
