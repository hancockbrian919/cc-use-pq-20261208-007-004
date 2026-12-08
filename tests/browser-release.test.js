import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {promises as fs} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {auditMarket} from '../src/release/audit.js';
import {readReport, verifyReport, reevaluateReport} from '../src/release/replay.js';
import {formatReport, saveReport} from '../src/release/report.js';
import {buildMarket, lazyAssets, entryClosure, chunkRole} from '../src/build/artifacts.js';
import {validateScenario} from '../src/lab/scenarios.js';
import {launchBrowser, executeSample} from '../src/lab/browser.js';
import {serveBuild} from '../src/lab/server.js';
import {selectOrders, generateOrders, mediaSchedule, acceptancePlan} from '../src/market/catalog.js';

let directory;
let report;
let filename;
const scenarios = [
  {
    name: 'cross-sector-detail',
    orderCount: 96,
    actions: [
      {type: 'filter', id: 'filter-culture', sector: 'culture'},
      {type: 'detail', id: 'detail-culture', sector: 'culture', select: true},
      {type: 'filter', id: 'filter-industry', sector: 'industry'},
      {type: 'detail', id: 'detail-industry', sector: 'industry', select: true},
      {type: 'compare', id: 'compare'},
    ],
    latencyMs: 15,
    bandwidthKbps: 10000,
    samples: 1,
  },
  {
    name: 'culture-only-detail',
    orderCount: 96,
    sector: 'culture',
    actions: [
      {type: 'filter', id: 'filter-culture', sector: 'culture'},
      {type: 'detail', id: 'detail-culture', sector: 'culture'},
    ],
    samples: 1,
  },
  {
    name: 'mobile-filter-only',
    orderCount: 240,
    sector: 'industry',
    actions: [{type: 'filter', id: 'filter', sector: 'industry'}],
    viewport: {width: 390, height: 844},
    latencyMs: 30,
    bandwidthKbps: 4000,
    cpuRate: 2,
    samples: 1,
  },
];

before(async () => {
  directory = await fs.mkdtemp(path.join(os.tmpdir(), 'release-test-'));
  const audited = await auditMarket({scenarios, output: directory});
  report = audited.report;
  filename = path.join(audited.location, 'report.json');
});

after(async () => {
  await fs.rm(directory, {recursive: true, force: true});
});

function splitEvidence() {
  return report.evidence.find(item => item.manifest.variant === 'split');
}
function singleEvidence() {
  return report.evidence.find(item => item.manifest.variant === 'single');
}
function measurement(evidence, scenarioName) {
  return evidence.measurements.find(item => item.scenario === scenarioName);
}

test('real Chromium shows identical business results in single bundle and split releases', () => {
  assert.equal(report.results.length, 2);
  const single = singleEvidence();
  const split = splitEvidence();
  assert.notEqual(single.manifest.id, split.manifest.id);
  assert.equal(single.measurements.length, scenarios.length);
  assert.equal(split.measurements.length, scenarios.length);
  assert.ok(report.comparison.initialGzipDelta < 0);
  for (const [index, candidate] of split.measurements.entries()) {
    const baseline = single.measurements[index];
    assert.equal(candidate.browserVersion, baseline.browserVersion);
    assert.equal(candidate.buildId, split.manifest.id);
    assert.deepEqual(candidate.observed, baseline.observed);
  }
  const cross = measurement(split, 'cross-sector-detail');
  const orders = generateOrders(96);
  const cultureId = selectOrders(orders, {sector: 'culture'})[0].id;
  const industryId = selectOrders(orders, {sector: 'industry'})[0].id;
  assert.deepEqual(cross.observed.comparisonIds, [cultureId, industryId]);
  assert.equal(cross.observed.steps['detail-culture'].id, cultureId);
  assert.equal(cross.observed.steps['detail-culture'].sector, 'culture');
  assert.equal(cross.observed.steps['detail-industry'].id, industryId);
  assert.equal(cross.observed.steps['detail-industry'].sector, 'industry');
  const cultureOrder = orders.find(order => order.id === cultureId);
  const industryOrder = orders.find(order => order.id === industryId);
  assert.equal(cross.observed.steps['detail-culture'].sectorRows, mediaSchedule(cultureOrder).length);
  assert.equal(cross.observed.steps['detail-industry'].sectorRows,
    acceptancePlan(industryOrder).length);
});

test('first screen pays no industry tooling cost and startup matches static entry closure', () => {
  const split = splitEvidence();
  const plan = split.manifest.chunkPlan;
  for (const item of split.measurements) {
    assert.deepEqual(new Set(item.grouped.startup.scripts), new Set(plan.initialScripts));
    for (const name of [...plan.sharedScripts, ...plan.sectorScripts.culture,
      ...plan.sectorScripts.industry]) {
      assert.equal(item.grouped.startup.scripts.includes(name), false,
        'lazy script absent from cold first screen: ' + name);
      const fetchedAtStartup = item.resources.some(resource =>
        resource.name === name && resource.phase === 'startup');
      assert.equal(fetchedAtStartup, false, 'lazy script not fetched during startup: ' + name);
    }
    assert.deepEqual(new Set(item.grouped.startup.scripts), entryClosure(split.manifest));
    assert.equal(item.grouped.startup.cacheHits, 0);
    assert.ok(item.navigation.transferBytes > 0);
    assert.ok(item.grouped.startup.dataTransferBytes > 0);
    assert.ok(item.coverage[0].cumulative.some(cover =>
      cover.name === split.manifest.entry && cover.used > 0));
  }
  const mobile = measurement(split, 'mobile-filter-only');
  assert.equal(mobile.grouped.filter.requests, 0);
  const lazy = lazyAssets(split.manifest);
  assert.ok(lazy.every(name => !mobile.resources.some(resource => resource.name === name)));
});

test('single industry visit requests only its own toolchain plus the shared chunk', () => {
  const split = splitEvidence();
  const plan = split.manifest.chunkPlan;
  const cultureOnly = measurement(split, 'culture-only-detail');
  const cultureChunk = plan.sectorScripts.culture[0];
  const industryChunk = plan.sectorScripts.industry[0];
  const sharedChunk = plan.sharedScripts[0];
  const detailPhase = cultureOnly.grouped['detail-culture'];
  assert.deepEqual(new Set(detailPhase.scripts), new Set([cultureChunk, sharedChunk]));
  assert.equal(cultureOnly.resources.some(resource => resource.name === industryChunk), false);
  assert.equal(cultureOnly.history.filter(request => request.path === '/' + industryChunk).length, 0);
  // 编码体按实际产物的 gzip 体积核对，传输体另含真实响应头，预算按实际传输计算。
  for (const name of [cultureChunk, sharedChunk]) {
    const resource = cultureOnly.resources.find(item => item.name === name);
    assert.equal(resource.encodedBytes, split.manifest.assets[name].gzipBytes);
    assert.equal(resource.decodedBytes, split.manifest.assets[name].bytes);
    assert.ok(resource.transferBytes >= split.manifest.assets[name].gzipBytes);
    assert.equal(chunkRole(split.manifest, name).sector,
      name === cultureChunk ? 'culture' : undefined);
  }
  assert.ok(cultureOnly.coverage[2].cumulative.some(cover =>
    cover.name === cultureChunk && cover.used > 0));
  assert.ok(cultureOnly.history.some(request =>
    request.path === '/api/orders/' + cultureOnly.observed.steps['detail-culture'].id));
  const planEvidence = cultureOnly.transferPlan;
  // transferPlan 以网络传输体汇总，包含真实响应头开销。
  const expectedWire = cultureOnly.resources
    .filter(resource => [cultureChunk, sharedChunk].includes(resource.name) &&
      resource.phase === 'detail-culture')
    .reduce((sum, resource) => sum + resource.transferBytes, 0);
  assert.equal(planEvidence.firstDetailTransferBytes, expectedWire);
  assert.equal(planEvidence.crossIndustryIncrementBytes, 0);
  assert.equal(planEvidence.sectorTransferBytes.industry, 0);
  assert.equal(planEvidence.sectorTransferBytes.culture,
    cultureOnly.resources.find(item => item.name === cultureChunk).transferBytes);
});

test('cross-industry switch does not retransfer shared code and comparison stays shared only', () => {
  const split = splitEvidence();
  const plan = split.manifest.chunkPlan;
  const cross = measurement(split, 'cross-sector-detail');
  const shared = plan.sharedScripts[0];
  const cultureChunk = plan.sectorScripts.culture[0];
  const industryChunk = plan.sectorScripts.industry[0];
  // 共享块在整个冷会话内只有一次网络请求，第二次进入不重新传输。
  assert.equal(cross.history.filter(request => request.path === '/' + shared).length, 1);
  assert.equal(cross.resources.filter(resource => resource.name === shared).length, 1);
  assert.deepEqual(new Set(cross.grouped['detail-culture'].scripts),
    new Set([shared, cultureChunk]));
  assert.deepEqual(new Set(cross.grouped['detail-industry'].scripts),
    new Set([industryChunk]));
  assert.equal(cross.grouped['detail-industry'].scriptTransferBytes,
    cross.resources.find(item => item.name === industryChunk).transferBytes);
  assert.equal(cross.grouped.compare.scripts.length, 0);
  for (const name of [cultureChunk, industryChunk]) {
    assert.equal(cross.history.filter(request => request.path === '/' + name).length, 1);
  }
  // 比选阶段只允许共享块，且共享块此前已传输，因此比选步骤零脚本传输。
  assert.equal(cross.grouped.compare.scriptTransferBytes, 0);
  const transfer = cross.transferPlan;
  assert.deepEqual(transfer.sectorsVisited, ['culture', 'industry']);
  assert.equal(transfer.crossIndustryIncrementBytes,
    cross.resources.find(item => item.name === industryChunk).transferBytes);
  assert.equal(transfer.sharedTransferBytes,
    cross.resources.find(item => item.name === shared).transferBytes);
  assert.equal(transfer.startupScriptTransferBytes,
    plan.initialScripts.reduce((sum, name) =>
      sum + cross.resources.find(item => item.name === name).transferBytes, 0));
  // 单包发布下没有任何懒块，但业务结果与拆包完全一致。
  const single = measurement(singleEvidence(), 'cross-sector-detail');
  assert.deepEqual(single.observed, cross.observed);
  assert.equal(single.transferPlan.sharedTransferBytes, 0);
  assert.equal(single.transferPlan.crossIndustryIncrementBytes, 0);
  assert.deepEqual(singleEvidence().manifest.chunkPlan.sectorScripts,
    {culture: [], industry: []});
});

test('report persists original evidence and may be reevaluated against tighter budgets', async () => {
  const parsed = await readReport(filename);
  assert.deepEqual(parsed, report);
  const confirmed = verifyReport(parsed);
  assert.deepEqual(confirmed, report.results);
  const tighter = reevaluateReport(parsed, {startupMs: 0, totalScriptBytes: 0});
  assert.equal(tighter.passed, false);
  assert.deepEqual(tighter.evidence, parsed.evidence);
  assert.equal(tighter.comparison.initialGzipDelta, parsed.comparison.initialGzipDelta);
  assert.ok(tighter.results.every(item => !item.passed));
  const text = formatReport(tighter);
  assert.match(text, /FAIL startupMs/);
  assert.match(text, /Candidate minus baseline/);
  assert.match(text, /Chunk plan/);
  assert.match(text, /cross-industry increment/);
  const saved = await saveReport(directory, tighter);
  assert.notEqual(saved, path.dirname(filename));
  const written = await readReport(path.join(saved, 'report.json'));
  assert.deepEqual(written, tighter);
  assert.deepEqual(await readReport(filename), report);
  const subdirs = await fs.readdir(directory);
  assert.ok(subdirs.every(name => !name.startsWith('.report-')));
});

test('report consistency rejects forged verdicts, boundary evidence and sector observations', () => {
  const incorrect = structuredClone(report);
  incorrect.passed = !incorrect.passed;
  assert.throws(() => verifyReport(incorrect), /incorrect release verdict/);
  const altered = structuredClone(report);
  altered.evidence[0].measurements[0].grouped.startup.transferBytes++;
  assert.throws(() => verifyReport(altered), /resource totals/);
  const incomplete = structuredClone(report);
  incomplete.evidence[0].measurements.pop();
  assert.throws(() => verifyReport(incomplete), /incomplete/);
  const splitIndex = report.evidence.findIndex(item => item.manifest.variant === 'split');
  const wrongSector = structuredClone(report);
  const step = wrongSector.evidence[splitIndex].measurements[0].observed.steps['detail-culture'];
  step.sector = 'industry';
  assert.throws(() => verifyReport(wrongSector), /current order/);
  const wrongRows = structuredClone(report);
  wrongRows.evidence[splitIndex].measurements[0].observed.steps['detail-culture'].sectorRows = 999;
  assert.throws(() => verifyReport(wrongRows), /sector tooling row count/);
  const wrongAsset = structuredClone(report);
  wrongAsset.evidence[splitIndex].measurements[0].resources
    .find(resource => resource.kind === 'script').decodedBytes++;
  assert.throws(() => verifyReport(wrongAsset), /does not match build/);
  const changedComparison = structuredClone(report);
  changedComparison.comparison.initialGzipDelta++;
  assert.throws(() => verifyReport(changedComparison), /comparison does not match/);
  const badStatus = structuredClone(report);
  badStatus.evidence[0].measurements[0].history[0].status = 500;
  assert.throws(() => verifyReport(badStatus), /unsuccessful HTTP/);
  const premature = structuredClone(report);
  const target = premature.evidence[splitIndex].measurements[1];
  const plan = premature.evidence[splitIndex].manifest.chunkPlan;
  const industryChunk = plan.sectorScripts.industry[0];
  target.history.push({path: '/' + industryChunk, method: 'GET', status: 200,
    bytes: 1, elapsedMs: 1});
  assert.throws(() => verifyReport(premature), /HTTP history/);
});

test('actual browser filtering, paging, and comparison persist across navigation within the market', async () => {
  const root = path.join(directory, 'manual');
  await buildMarket(root);
  const scenario = validateScenario({
    name: 'manual', orderCount: 120,
    actions: [{type: 'filter', id: 'filter', sector: 'public'}],
  });
  const server = await serveBuild(root, scenario);
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage();
    await page.goto(server.origin);
    await page.waitForFunction(() => document.body.dataset.ready === 'true');
    const expected = selectOrders(server.orders, {});
    const first = expected[0].id;
    await page.locator('[data-select="' + first + '"]').click();
    assert.equal(await page.locator('#selection-count').textContent(), '1');
    await page.locator('#next').click();
    assert.match(await page.locator('#page-number').textContent(), /^2 /);
    const ids = await page.locator('article').evaluateAll(items => items.map(item => item.dataset.order));
    assert.deepEqual(ids, expected.slice(30, 60).map(item => item.id));
    await page.locator('#sector').selectOption('public');
    await page.evaluate(() => { window.__marketNextStep = 'filter'; });
    await page.locator('#filter').click();
    await page.waitForFunction(() => performance.getEntriesByName('filter-ready').length > 0);
    assert.equal(await page.locator('#selection-count').textContent(), '1');
    const filtered = selectOrders(server.orders, {sector: 'public'});
    assert.equal(await page.locator('#results').getAttribute('data-count'), String(filtered.length));
    await page.evaluate(() => { window.__marketNextStep = 'compare'; });
    await page.locator('#compare').click();
    await page.waitForFunction(() => document.getElementById('panel').dataset.comparisonCount === '1');
    assert.equal(await page.locator('#panel table tr').count(), 2);
    assert.match(await page.locator('#panel').textContent(), new RegExp(expected[0].title));
    await page.locator('#close').click();
    assert.equal(await page.locator('#panel').isVisible(), false);
    await page.locator('input[name=text]').fill('no-match');
    await page.locator('#filter').click();
    assert.equal(await page.locator('#results').getAttribute('data-count'), '0');
    assert.equal(await page.locator('#previous').isDisabled(), true);
    assert.equal(await page.locator('#next').isDisabled(), true);
    assert.equal(await page.locator('#selection-count').textContent(), '1');
    await page.close();
  } finally {
    await browser.close();
    await server.close();
  }
});

test('real detail response delay is included in the detail step and samples retain separate identity', async () => {
  const root = path.join(directory, 'delayed');
  const manifest = await buildMarket(root);
  const scenario = validateScenario({
    name: 'delayed-detail',
    orderCount: 80,
    sector: 'culture',
    actions: [
      {type: 'filter', id: 'filter-culture', sector: 'culture'},
      {type: 'detail', id: 'detail-culture', sector: 'culture'},
    ],
    detailDelayMs: 180,
  });
  const browser = await launchBrowser();
  try {
    const result = await executeSample(browser, root, scenario, 1);
    assert.equal(result.buildId, manifest.id);
    const request = result.history.find(item =>
      item.path === '/api/orders/' + result.observed.steps['detail-culture'].id);
    assert.ok(request.elapsedMs >= 170);
    assert.ok(result.durations['detail-culture'] >= 170);
    assert.ok(result.grouped['detail-culture'].dataTransferBytes > 0);
    assert.equal(result.sample, 1);
  } finally {
    await browser.close();
  }
});
