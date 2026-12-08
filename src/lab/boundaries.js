import {chunkRole} from '../build/artifacts.js';

// 以实际产物的 chunkPlan 为准，核对浏览器资源与 HTTP 历史的真实归属。
// 不靠文件数量推断按需加载，而是逐脚本核对请求阶段、传输字节与重传情况。
export function expectedFirstPhases(manifest, steps) {
  const plan = manifest.chunkPlan;
  const firstPhase = new Map();
  for (const name of plan.sharedScripts) firstPhase.set(name, null);
  for (const sector of ['culture', 'industry']) {
    for (const name of plan.sectorScripts[sector]) firstPhase.set(name, null);
  }
  for (const step of steps) {
    if (step.type === 'detail') {
      if (firstPhase.get(plan.sharedScripts[0]) === null) {
        for (const name of plan.sharedScripts) firstPhase.set(name, step.id);
      }
      for (const name of plan.sectorScripts[step.sector]) {
        if (firstPhase.get(name) === null) firstPhase.set(name, step.id);
      }
    } else if (step.type === 'compare') {
      for (const name of plan.sharedScripts) {
        if (firstPhase.get(name) === null) firstPhase.set(name, step.id);
      }
    }
  }
  return firstPhase;
}

function assertEqualSets(actual, expected, message) {
  const a = [...actual].sort();
  const e = [...expected].sort();
  if (JSON.stringify(a) !== JSON.stringify(e)) {
    throw new Error(message + ': expected ' + JSON.stringify(e) + ', observed ' + JSON.stringify(a));
  }
}

export function validateChunkBoundaries({manifest, resources, history, scenario}) {
  const plan = manifest.chunkPlan;
  const steps = scenario.steps;
  const scriptResources = resources.filter(resource => resource.kind === 'script');
  const seen = new Map();
  const byPhase = new Map(['startup', ...steps.map(step => step.id)]
    .map(phase => [phase, []]));
  for (const resource of scriptResources) {
    const role = chunkRole(manifest, resource.name);
    if (role.role === 'unknown') throw new Error('script absent from chunk plan: ' + resource.name);
    if (seen.has(resource.name)) {
      throw new Error('script transferred more than once within the cold session: ' + resource.name);
    }
    seen.set(resource.name, resource);
    if (!byPhase.has(resource.phase)) throw new Error('script in unknown phase: ' + resource.name);
    byPhase.get(resource.phase).push(resource);
    const asset = manifest.assets[resource.name];
    // 冷上下文禁用缓存，网络传输的编码体必须与产物 gzip 字节完全一致。
    if (!resource.cached && resource.encodedBytes !== asset.gzipBytes) {
      throw new Error('transfer bytes do not match built artifact: ' + resource.name);
    }
    if (resource.cached) throw new Error('unexpected cache hit for cold-context script: ' + resource.name);
  }
  // 首屏只能包含入口静态闭包，任何专属/共享懒块都不得提前请求。
  assertEqualSets(byPhase.get('startup').map(item => item.name),
    plan.initialScripts, 'startup script boundary');
  const firstPhase = expectedFirstPhases(manifest, steps);
  const expectedByPhase = new Map(['startup', ...steps.map(step => step.id)]
    .map(phase => [phase, []]));
  for (const name of plan.initialScripts) expectedByPhase.get('startup').push(name);
  for (const [name, phase] of firstPhase) {
    if (phase === null) {
      if (seen.has(name)) {
        throw new Error('industry-specific script requested without its detail step: ' + name);
      }
      continue;
    }
    expectedByPhase.get(phase).push(name);
  }
  for (const step of steps) {
    assertEqualSets(byPhase.get(step.id).map(item => item.name),
      expectedByPhase.get(step.id), 'script boundary at step ' + step.id);
    if (step.type === 'filter' && byPhase.get(step.id).length > 0) {
      throw new Error('filter step must not transfer scripts');
    }
    if (step.type === 'compare') {
      for (const resource of byPhase.get(step.id)) {
        if (chunkRole(manifest, resource.name).role === 'sector') {
          throw new Error('comparison must not pull industry-specific scripts');
        }
      }
    }
  }
  // HTTP 历史独立佐证：每个懒块最多一条 200 记录，且只在其预期步骤存在时出现。
  const lazyNames = new Set([
    ...plan.sharedScripts,
    ...plan.sectorScripts.culture,
    ...plan.sectorScripts.industry,
  ]);
  for (const name of lazyNames) {
    const hits = history.filter(request => request.path === '/' + name);
    if (firstPhase.get(name) === null) {
      if (hits.length !== 0) throw new Error('unrequested chunk appears in HTTP history: ' + name);
    } else if (hits.length !== 1 || hits[0].status !== 200) {
      throw new Error('chunk must be fetched exactly once over the network: ' + name);
    }
  }
  const detailRequests = history.filter(request =>
    request.path.startsWith('/api/orders/')).length;
  if (detailRequests !== steps.filter(step => step.type === 'detail').length) {
    throw new Error('detail API request count does not match detail steps');
  }
  return {firstPhase, scriptResources};
}

// 按工况汇总实际传输预算，区分首屏、首次行业详情与跨行业切换。
export function transferPlan(manifest, resources, scenario) {
  const plan = manifest.chunkPlan;
  const firstPhase = expectedFirstPhases(manifest, scenario.steps);
  const byName = new Map(resources
    .filter(resource => resource.kind === 'script')
    .map(resource => [resource.name, resource]));
  const sum = names => names.reduce((total, name) =>
    total + (byName.get(name)?.transferBytes ?? 0), 0);
  const encoded = names => names.reduce((total, name) =>
    total + (byName.get(name)?.encodedBytes ?? 0), 0);
  const detailSteps = scenario.steps.filter(step => step.type === 'detail');
  const sectors = [...new Set(detailSteps.map(step => step.sector))];
  const result = {
    startupScriptTransferBytes: sum(plan.initialScripts),
    startupScriptEncodedBytes: encoded(plan.initialScripts),
    sharedTransferBytes: 0,
    sectorTransferBytes: {culture: 0, industry: 0},
    firstDetailTransferBytes: 0,
    crossIndustryIncrementBytes: 0,
    sectorsVisited: sectors,
  };
  result.sharedTransferBytes = sum(plan.sharedScripts);
  for (const sector of ['culture', 'industry']) {
    result.sectorTransferBytes[sector] = sum(plan.sectorScripts[sector]);
  }
  if (detailSteps.length) {
    const first = detailSteps[0];
    result.firstDetailTransferBytes = [...plan.sharedScripts,
      ...plan.sectorScripts[first.sector]]
      .filter(name => firstPhase.get(name) === first.id)
      .reduce((total, name) => total + (byName.get(name)?.transferBytes ?? 0), 0);
  }
  if (sectors.length > 1) {
    const second = detailSteps.find(step => step.sector === sectors[1]);
    result.crossIndustryIncrementBytes = plan.sectorScripts[second.sector]
      .filter(name => firstPhase.get(name) === second.id)
      .reduce((total, name) => total + (byName.get(name)?.transferBytes ?? 0), 0);
  }
  return result;
}
