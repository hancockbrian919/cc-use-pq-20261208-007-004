import {promises as fs} from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

export async function saveReport(directory, report) {
  await fs.mkdir(directory, {recursive: true});
  const id = randomUUID();
  const stage = await fs.mkdtemp(path.join(directory, '.report-'));
  const destination = path.join(directory, id);
  try {
    await fs.writeFile(path.join(stage, 'report.json'), JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
    await fs.writeFile(path.join(stage, 'summary.txt'), formatReport(report), {flag: 'wx'});
    await fs.rename(stage, destination);
    return destination;
  } finally {
    await fs.rm(stage, {recursive: true, force: true});
  }
}

export function formatReport(report) {
  const lines = ['Opportunity pool browser performance audit', ''];
  for (const result of report.results) {
    lines.push(result.build.variant + ' ' + result.build.id, result.passed ? 'PASS' : 'FAIL');
    for (const check of result.assetChecks) {
      lines.push(formatCheck(check));
    }
    lines.push(...formatChunkPlan(result.build));
    for (const sample of result.scenarios) {
      lines.push('Scenario ' + sample.scenario.name + ' (Chromium ' + sample.browserVersion + ')');
      for (const check of sample.checks) {
        lines.push(formatCheck(check));
      }
      lines.push(...formatTransfer(sample));
    }
    lines.push('');
  }
  if (report.comparison) {
    lines.push('Candidate minus baseline',
      'Initial gzip bytes: ' + report.comparison.initialGzipDelta,
      'Total script bytes: ' + report.comparison.totalScriptDelta);
    for (const difference of report.comparison.differences) {
      lines.push(difference.name);
      for (const [metric, delta] of Object.entries(difference.p90Delta)) {
        lines.push('  ' + metric + ' ' + delta.toFixed(2));
      }
    }
  }
  return lines.join('\n') + '\n';
}

function formatChunkPlan(build) {
  const plan = build.chunkPlan;
  const lines = ['  Chunk plan (derived from emitted artifacts)'];
  lines.push('    initial: ' + plan.initialScripts.join(', '));
  lines.push('    shared across sectors: ' + plan.sharedScripts.join(', '));
  for (const sector of ['culture', 'industry']) {
    lines.push('    ' + sector + ' only: ' + plan.sectorScripts[sector].join(', '));
  }
  lines.push('    shared gzip ' + build.sharedGzipBytes + ' B · culture gzip ' +
    build.sectorGzipBytes.culture + ' B · industry gzip ' + build.sectorGzipBytes.industry + ' B');
  return lines;
}

function formatTransfer(sample) {
  const lines = ['  Transfer attribution per sample (network bytes from actual artifacts)'];
  for (const item of sample.transferEvidence) {
    const sectors = item.sectorsVisited.join('+') || 'none';
    lines.push('    sample ' + item.sample + ' [' + sectors + '] startup ' +
      item.startupScriptTransferBytes + ' B, first industry detail ' +
      item.firstDetailTransferBytes + ' B, cross-industry increment ' +
      item.crossIndustryIncrementBytes + ' B, shared ' + item.sharedTransferBytes +
      ' B, culture ' + item.sectorTransferBytes.culture + ' B, industry ' +
      item.sectorTransferBytes.industry + ' B');
  }
  return lines;
}

function formatCheck(check) {
  return '  ' + (check.passed ? 'PASS' : 'FAIL') + ' ' + check.metric + ' ' +
    check.actual.toFixed(2) + ' / ' + check.limit + ' ' + check.unit;
}
