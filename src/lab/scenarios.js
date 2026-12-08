const allowedSectors = new Set(['culture', 'industry', 'commerce', 'public']);
const allowedTypes = new Set(['filter', 'detail', 'compare']);
const stepIdPattern = /^[a-z][a-z0-9-]{0,39}$/;

function number(value, min, max, field, integer = true) {
  if (!(typeof value === 'number' && Number.isFinite(value) &&
      value >= min && value <= max && (!integer || Number.isInteger(value)))) {
    throw new RangeError('invalid scenario ' + field);
  }
  return value;
}

// 旧的动作简写会被规范化为显式步骤，保持既有工况配置可读。
function normalizeStep(input, index, fallbackSector) {
  const step = typeof input === 'string' ? {type: input} : input;
  if (!step || typeof step !== 'object') throw new Error('invalid scenario step');
  const type = step.type;
  if (!allowedTypes.has(type)) throw new Error('invalid scenario action');
  const id = step.id ?? (index === 0 && type === 'filter' ? 'filter' : type);
  if (!stepIdPattern.test(id)) throw new Error('invalid step id: ' + id);
  const normalized = {id, type};
  if (type === 'filter') {
    const sector = step.sector ?? fallbackSector ?? '';
    if (sector && !allowedSectors.has(sector)) throw new Error('unknown sector');
    normalized.sector = sector;
  } else if (type === 'detail') {
    const sector = step.sector ?? (typeof input === 'string' ? fallbackSector : undefined);
    if (!allowedSectors.has(sector)) throw new Error('detail step needs a known sector');
    normalized.sector = sector;
    if (step.select !== undefined && typeof step.select !== 'boolean') {
      throw new Error('invalid detail select flag');
    }
    normalized.select = step.select === true;
  } else if (step.sector !== undefined) {
    throw new Error('comparison steps do not carry a sector');
  }
  return Object.freeze(normalized);
}

export function normalizeSteps(actions, fallbackSector = '') {
  if (!Array.isArray(actions) || actions.length === 0) {
    throw new Error('invalid scenario actions');
  }
  const ids = new Set();
  const steps = actions.map((action, index) => {
    const step = normalizeStep(action, index, fallbackSector);
    if (ids.has(step.id)) throw new Error('duplicate step id: ' + step.id);
    ids.add(step.id);
    return step;
  });
  if (steps[0].type !== 'filter') throw new Error('scenario needs a filter phase first');
  const compareIndex = steps.findIndex(step => step.type === 'compare');
  if (compareIndex !== -1 && compareIndex !== steps.length - 1) {
    throw new Error('comparison must be the final step');
  }
  for (let index = 1; index < steps.length; index++) {
    const step = steps[index];
    if (step.type === 'filter') continue;
    const priorFilter = steps.slice(0, index).some(previous =>
      previous.type === 'filter' && (step.type !== 'detail' || previous.sector === step.sector));
    if (!priorFilter) throw new Error('step ' + step.id + ' has no matching preceding filter');
  }
  return steps;
}

export function validateScenario(value) {
  if (!value || typeof value !== 'object' ||
      !/^[a-z][a-z0-9-]{0,49}$/.test(value.name)) {
    throw new Error('invalid scenario name');
  }
  const steps = normalizeSteps(value.actions, value.sector);
  const sector = value.sector ?? steps.find(step => step.type === 'filter')?.sector ?? '';
  if (sector && !allowedSectors.has(sector)) throw new Error('unknown sector');
  return buildScenario(value, steps, sector);
}

// 报告中已经显式保存步骤，回读时直接校验结构化步骤，避免再走字符串简写推断。
export function validateStoredScenario(value) {
  if (!value || typeof value !== 'object' ||
      !/^[a-z][a-z0-9-]{0,49}$/.test(value.name)) {
    throw new Error('invalid scenario name');
  }
  const steps = normalizeSteps(value.steps ?? value.actions, value.sector);
  const sector = value.sector ?? steps.find(step => step.type === 'filter')?.sector ?? '';
  if (sector && !allowedSectors.has(sector)) throw new Error('unknown sector');
  return buildScenario(value, steps, sector);
}

function buildScenario(value, steps, sector) {
  return Object.freeze({
    name: value.name,
    orderCount: number(value.orderCount, 8, 12000, 'orderCount'),
    sector,
    actions: steps.map(step => step.type),
    steps,
    latencyMs: number(value.latencyMs ?? 0, 0, 3000, 'latencyMs'),
    bandwidthKbps: number(value.bandwidthKbps ?? 10000, 32, 1000000, 'bandwidthKbps'),
    cpuRate: number(value.cpuRate ?? 1, 1, 8, 'cpuRate', false),
    viewport: {
      width: number(value.viewport?.width ?? 1024, 320, 1920, 'width'),
      height: number(value.viewport?.height ?? 768, 400, 1440, 'height'),
    },
    samples: number(value.samples ?? 1, 1, 5, 'samples'),
    detailDelayMs: number(value.detailDelayMs ?? 0, 0, 3000, 'detailDelayMs'),
  });
}

export function validateScenarios(values) {
  if (!Array.isArray(values) || values.length < 1 || values.length > 12) {
    throw new Error('provide one to twelve scenarios');
  }
  const names = new Set();
  return values.map(value => {
    const result = validateStoredScenario(value);
    if (names.has(result.name)) throw new Error('duplicate scenario name');
    names.add(result.name);
    return result;
  });
}

export const defaultScenarios = [
  {
    name: 'desk-cross-sector',
    orderCount: 240,
    sector: 'culture',
    actions: [
      {type: 'filter', id: 'filter-culture', sector: 'culture'},
      {type: 'detail', id: 'detail-culture', sector: 'culture', select: true},
      {type: 'filter', id: 'filter-industry', sector: 'industry'},
      {type: 'detail', id: 'detail-industry', sector: 'industry', select: true},
      {type: 'compare', id: 'compare'},
    ],
    latencyMs: 20,
    bandwidthKbps: 10000,
    cpuRate: 1,
    samples: 2,
  },
  {
    name: 'desk-culture-only',
    orderCount: 240,
    sector: 'culture',
    actions: [
      {type: 'filter', id: 'filter-culture', sector: 'culture'},
      {type: 'detail', id: 'detail-culture', sector: 'culture'},
    ],
    latencyMs: 20,
    bandwidthKbps: 10000,
    cpuRate: 1,
    samples: 1,
  },
  {
    name: 'desk-industry-only',
    orderCount: 240,
    sector: 'industry',
    actions: [
      {type: 'filter', id: 'filter-industry', sector: 'industry'},
      {type: 'detail', id: 'detail-industry', sector: 'industry'},
    ],
    latencyMs: 20,
    bandwidthKbps: 10000,
    cpuRate: 1,
    samples: 1,
  },
  {
    name: 'mobile-filter',
    orderCount: 1200,
    sector: 'industry',
    actions: [{type: 'filter', id: 'filter', sector: 'industry'}],
    latencyMs: 90,
    bandwidthKbps: 1800,
    cpuRate: 3,
    viewport: {width: 390, height: 844},
    samples: 2,
  },
];
