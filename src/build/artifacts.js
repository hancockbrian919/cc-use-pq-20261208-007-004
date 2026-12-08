import {rollup} from 'rollup';
import {promises as fs} from 'node:fs';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {gzipSync} from 'node:zlib';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

export function hash(content) {
  return createHash('sha256').update(content).digest('hex');
}

function relativeOutput(root, output) {
  const name = path.relative(root, path.resolve(ROOT, output)).split(path.sep).join('/');
  if (name.startsWith('../') || !name || path.isAbsolute(name)) {
    throw new Error('output outside build directory');
  }
  return name;
}

function compression(buffer) {
  return gzipSync(buffer, {level: 6}).length;
}

export function entryClosure(manifest) {
  const visited = new Set();
  const queue = [manifest.entry];
  while (queue.length) {
    const name = queue.pop();
    if (visited.has(name)) continue;
    const asset = manifest.assets[name];
    if (!asset) throw new Error('unresolved build dependency: ' + name);
    visited.add(name);
    for (const edge of asset.imports) {
      if (edge.kind !== 'dynamic-import') queue.push(edge.name);
    }
  }
  return visited;
}

export function lazyAssets(manifest) {
  const initial = entryClosure(manifest);
  return Object.keys(manifest.assets).filter(name =>
    manifest.assets[name].type === 'script' && !initial.has(name));
}

const sectorModulePrefixes = {
  culture: 'src/market/sectors/culture.js',
  industry: 'src/market/sectors/industry.js',
};

// 按实际产物的模块归属与依赖边划分首屏、跨行业共享与行业专属脚本。
export function deriveChunkPlan(assets, entry) {
  const initial = entryClosure({entry, assets});
  const plan = {
    initialScripts: [...initial].sort(),
    sharedScripts: [],
    sectorScripts: {culture: [], industry: []},
  };
  for (const [name, asset] of Object.entries(assets)) {
    if (asset.type !== 'script' || initial.has(name)) continue;
    const sources = asset.modules.map(module => module.source);
    let owner = null;
    for (const [sector, prefix] of Object.entries(sectorModulePrefixes)) {
      if (sources.some(source => source === prefix)) {
        if (owner) throw new Error('chunk claims multiple sector toolchains: ' + name);
        owner = sector;
      }
    }
    if (owner) {
      const foreign = sources.filter(source =>
        !source.startsWith(sectorModulePrefixes[owner]));
      if (foreign.length) {
        throw new Error('sector chunk ' + name + ' contains foreign module: ' + foreign.join(','));
      }
      const sharedEdge = asset.imports.some(edge =>
        edge.kind === 'import-statement' && !initial.has(edge.name));
      if (!sharedEdge) throw new Error('sector chunk ' + name + ' lacks shared detail edge');
      plan.sectorScripts[owner].push(name);
    } else {
      plan.sharedScripts.push(name);
    }
  }
  plan.sharedScripts.sort();
  plan.sectorScripts.culture.sort();
  plan.sectorScripts.industry.sort();
  const classified = new Set([
    ...plan.initialScripts, ...plan.sharedScripts,
    ...plan.sectorScripts.culture, ...plan.sectorScripts.industry,
  ]);
  const scripts = Object.keys(assets).filter(name => assets[name].type === 'script');
  if (classified.size !== scripts.length || scripts.some(name => !classified.has(name))) {
    throw new Error('chunk plan does not cover every emitted script');
  }
  // 每个行业专属块必须静态挂接到同一个跨行业共享块，证明公共逻辑可复用。
  for (const sector of Object.keys(plan.sectorScripts)) {
    for (const name of plan.sectorScripts[sector]) {
      const edges = assets[name].imports
        .filter(edge => edge.kind === 'import-statement')
        .map(edge => edge.name);
      const shared = edges.filter(edge => plan.sharedScripts.includes(edge));
      if (shared.length !== 1) {
        throw new Error('sector chunk ' + name + ' must bind exactly one shared chunk');
      }
    }
  }
  return plan;
}

export function chunkRole(manifest, name) {
  const plan = manifest.chunkPlan;
  if (!plan) throw new Error('manifest lacks chunk plan');
  if (plan.initialScripts.includes(name)) return {role: 'initial'};
  if (plan.sharedScripts.includes(name)) return {role: 'shared'};
  for (const sector of ['culture', 'industry']) {
    if (plan.sectorScripts[sector].includes(name)) return {role: 'sector', sector};
  }
  return {role: 'unknown'};
}

export function validateManifest(value) {
  if (value.schema !== 1 || !['split', 'single'].includes(value.variant) ||
      typeof value.assets !== 'object' || value.assets === null ||
      !Object.hasOwn(value.assets, value.entry)) {
    throw new Error('invalid manifest');
  }
  for (const [name, asset] of Object.entries(value.assets)) {
    if (name.startsWith('/') || name.includes('..') || name.includes('\\') ||
        !Number.isSafeInteger(asset.bytes) || asset.bytes < 0 ||
        !Number.isSafeInteger(asset.gzipBytes) || asset.gzipBytes < 0 ||
        !/^[a-f0-9]{64}$/.test(asset.sha256) ||
        !['script', 'style', 'document'].includes(asset.type) ||
        !Array.isArray(asset.imports) || !Array.isArray(asset.modules)) {
      throw new Error('invalid manifest asset ' + name);
    }
    for (const edge of asset.imports) {
      if (!Object.hasOwn(value.assets, edge.name)) {
        throw new Error('unresolved build edge ' + edge.name);
      }
    }
  }
  const plan = value.chunkPlan;
  if (!plan || !Array.isArray(plan.initialScripts) || !Array.isArray(plan.sharedScripts) ||
      !plan.sectorScripts || !Array.isArray(plan.sectorScripts.culture) ||
      !Array.isArray(plan.sectorScripts.industry)) {
    throw new Error('invalid chunk plan');
  }
  for (const name of [...plan.initialScripts, ...plan.sharedScripts,
    ...plan.sectorScripts.culture, ...plan.sectorScripts.industry]) {
    if (value.assets[name]?.type !== 'script') throw new Error('chunk plan references non-script: ' + name);
  }
  if (JSON.stringify(plan) !== JSON.stringify(deriveChunkPlan(value.assets, value.entry))) {
    throw new Error('chunk plan does not match emitted artifacts');
  }
  const digest = hash(JSON.stringify({
    variant: value.variant,
    entry: value.entry,
    assets: value.assets,
    chunkPlan: value.chunkPlan,
  }));
  if (digest !== value.id) {
    throw new Error('manifest identity mismatch');
  }
  entryClosure(value);
  return value;
}

export async function readBuild(root) {
  const manifest = validateManifest(JSON.parse(
    await fs.readFile(path.join(root, 'manifest.json'), 'utf8'),
  ));
  for (const [name, asset] of Object.entries(manifest.assets)) {
    const content = await fs.readFile(path.join(root, name));
    if (content.length !== asset.bytes || hash(content) !== asset.sha256 ||
        compression(content) !== asset.gzipBytes) {
      throw new Error('asset integrity mismatch: ' + name);
    }
  }
  return manifest;
}

async function assetInfo(root, name, type, imports = [], modules = []) {
  const contents = await fs.readFile(path.join(root, name));
  return {
    type,
    bytes: contents.length,
    gzipBytes: compression(contents),
    sha256: hash(contents),
    imports,
    modules,
  };
}

export async function buildMarket(root, variant = 'split') {
  if (!['split', 'single'].includes(variant)) {
    throw new Error('unknown build variant');
  }
  root = path.resolve(root);
  await fs.mkdir(path.dirname(root), {recursive: true});
  const stage = await fs.mkdtemp(path.join(path.dirname(root), '.market-build-'));
  try {
    const bundle = await rollup({
      input: path.join(ROOT, 'src/market/page.js'),
    });
    let result;
    try {
      result = await bundle.write({
        dir: stage,
        format: 'esm',
        inlineDynamicImports: variant === 'single',
        entryFileNames: 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        compact: true,
      });
    } finally {
      await bundle.close();
    }
    const assets = {};
    let entry;
    for (const chunk of result.output.sort((a, b) => a.fileName.localeCompare(b.fileName))) {
      if (chunk.type !== 'chunk') throw new Error('unexpected emitted asset');
      const name = relativeOutput(stage, path.join(stage, chunk.fileName));
      if (chunk.isEntry) entry = name;
      const imports = [
        ...chunk.imports.map(name => ({name, kind: 'import-statement'})),
        ...chunk.dynamicImports.map(name => ({name, kind: 'dynamic-import'})),
      ];
      const modules = Object.entries(chunk.modules)
        .map(([source, detail]) => ({
          source: path.relative(ROOT, source).split(path.sep).join('/'),
          bytes: detail.renderedLength,
        }))
        .sort((a, b) => a.source.localeCompare(b.source));
      assets[name] = await assetInfo(stage, name, 'script', imports, modules);
    }
    if (!entry) throw new Error('entrypoint not produced');
    const shell = await fs.readFile(path.join(ROOT, 'src/market/shell.html'), 'utf8');
    await fs.writeFile(path.join(stage, 'index.html'), shell.replace('{{ENTRY}}', '/' + entry));
    await fs.copyFile(path.join(ROOT, 'src/market/market.css'), path.join(stage, 'market.css'));
    assets['index.html'] = await assetInfo(stage, 'index.html', 'document');
    assets['market.css'] = await assetInfo(stage, 'market.css', 'style');
    const chunkPlan = deriveChunkPlan(assets, entry);
    const manifest = {schema: 1, variant, entry, assets, chunkPlan};
    manifest.id = hash(JSON.stringify({variant, entry, assets, chunkPlan}));
    validateManifest(manifest);
    await fs.writeFile(path.join(stage, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    // The published directory is immutable. Rebuilding the same identity is idempotent.
    try {
      await fs.rename(stage, root);
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
      const existing = await readBuild(root);
      if (existing.id !== manifest.id) {
        throw new Error('build directory already contains a different release');
      }
    }
    return manifest;
  } finally {
    await fs.rm(stage, {recursive: true, force: true});
  }
}

export function buildSummary(manifest) {
  const initial = entryClosure(manifest);
  const plan = manifest.chunkPlan;
  const result = {
    id: manifest.id,
    variant: manifest.variant,
    initialBytes: 0,
    initialGzipBytes: 0,
    lazyBytes: 0,
    totalScriptBytes: 0,
    initialScripts: [...initial],
    lazyScripts: lazyAssets(manifest),
    chunkPlan: plan,
    sharedGzipBytes: 0,
    sectorGzipBytes: {culture: 0, industry: 0},
  };
  for (const name of plan.sharedScripts) result.sharedGzipBytes += manifest.assets[name].gzipBytes;
  for (const sector of ['culture', 'industry']) {
    for (const name of plan.sectorScripts[sector]) {
      result.sectorGzipBytes[sector] += manifest.assets[name].gzipBytes;
    }
  }
  for (const [name, asset] of Object.entries(manifest.assets)) {
    if (asset.type !== 'script') continue;
    result.totalScriptBytes += asset.bytes;
    if (initial.has(name)) {
      result.initialBytes += asset.bytes;
      result.initialGzipBytes += asset.gzipBytes;
    } else {
      result.lazyBytes += asset.bytes;
    }
  }
  return result;
}
