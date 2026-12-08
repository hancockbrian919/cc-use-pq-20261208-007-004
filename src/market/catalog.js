const sectors = [
  {id: 'culture', label: '文旅', skills: ['animation', 'video', 'design']},
  {id: 'public', label: '公共服务', skills: ['web', 'data', 'design']},
  {id: 'industry', label: '企业数字化', skills: ['web', 'data', 'automation']},
  {id: 'commerce', label: '电商', skills: ['video', 'design', 'automation']},
];

export const skillLabels = Object.freeze({
  animation: '动画', video: '视频', design: '视觉设计',
  web: '网页', data: '数据', automation: '自动化',
});

export const sectorLabels = Object.freeze(
  Object.fromEntries(sectors.map(sector => [sector.id, sector.label])),
);

export function generateOrders(count) {
  if (!Number.isInteger(count) || count < 8 || count > 12000) {
    throw new RangeError('order count must be between 8 and 12000');
  }
  return Array.from({length: count}, (_, index) => {
    const sector = sectors[index % sectors.length];
    const sequence = Math.floor(index / sectors.length);
    const amount = 2000 + (index * 7919 % 48000);
    const duration = 3 + (index * 7 % 30);
    const id = 'OP-' + String(index + 1).padStart(5, '0');
    return {
      id,
      title: sector.label + '项目 ' + String(sequence + 1),
      sector: sector.id,
      skills: [sector.skills[sequence % 3], sector.skills[(sequence + 1) % 3]],
      amount,
      duration,
      available: index % 11 !== 0,
      district: ['东区', '西区', '南区'][index % 3],
      updated: 1700000000000 + index * 3600000,
    };
  });
}

function boundedWindow(rows, duration) {
  let cursor = 1;
  for (const row of rows) {
    if (cursor > duration) {
      row.startDay = duration;
      row.endDay = duration;
      continue;
    }
    const span = Math.max(1, row.endDay - row.startDay + 1);
    row.startDay = cursor;
    row.endDay = Math.min(duration, cursor + span - 1);
    cursor = row.endDay + 1;
  }
  // 工期不足以容纳全部窗口时，把被压缩到同一天的窗口并入前一窗口，保留全部交付项名称。
  for (let index = rows.length - 1; index > 0; index--) {
    if (rows[index].startDay <= rows[index - 1].startDay) {
      rows[index - 1].endDay = rows[index].endDay;
      rows[index - 1].name += '、' + rows[index].name;
      if (rows[index].deliverable === 'review') rows[index - 1].deliverable = 'review';
      rows.splice(index, 1);
    }
  }
  return rows;
}

// 文旅订单：视频/动画交付时间安排，按工期确定性切分制作窗口。
export function mediaSchedule(order) {
  const media = order.skills.filter(skill => skill === 'video' || skill === 'animation');
  const picked = media.length ? [...new Set(media)] : ['video'];
  const span = Math.max(2, Math.round(order.duration / (picked.length + 1)));
  const rows = picked.map(skill => ({
    name: skillLabels[skill] + '制作',
    deliverable: skill,
    startDay: 1,
    endDay: span,
  }));
  rows.push({name: '成片验收', deliverable: 'review', startDay: 1, endDay: Math.max(1, span)});
  return boundedWindow(rows, order.duration);
}

// 企业数字化订单：网页/数据交付的验收计划，每个交付物带独立审阅窗口。
export function acceptancePlan(order) {
  const digital = order.skills.filter(skill => skill === 'web' || skill === 'data');
  const picked = digital.length ? [...new Set(digital)] : ['web'];
  const span = Math.max(2, Math.floor(order.duration / (picked.length + 1)));
  const rows = picked.map(skill => ({
    name: skillLabels[skill] + '交付验收',
    deliverable: skill,
    startDay: 1,
    endDay: span,
    reviewDays: 2 + (order.duration % 4),
  }));
  rows.push({
    name: '整体终验',
    deliverable: 'review',
    startDay: 1,
    endDay: span,
    reviewDays: 3 + (order.duration % 3),
  });
  return boundedWindow(rows, order.duration);
}

export function orderDetail(order) {
  const detail = {
    id: order.id,
    description: '本地示例：' + order.title + '，需交付可审核的数字产品。',
    deliverables: order.skills.map(skill => ({
      skill,
      label: skillLabels[skill],
      reviewDays: 2 + (order.duration % 4),
    })),
    milestones: [
      {name: '需求确认', day: 1, percent: 20},
      {name: '阶段审阅', day: Math.ceil(order.duration / 2), percent: 40},
      {name: '验收结算', day: order.duration, percent: 40},
    ],
  };
  if (order.sector === 'culture') detail.mediaSchedule = mediaSchedule(order);
  if (order.sector === 'industry') detail.acceptancePlan = acceptancePlan(order);
  return detail;
}

export function normalizeQuery(input = {}) {
  const sector = String(input.sector ?? '');
  const skill = String(input.skill ?? '');
  if (sector && !Object.hasOwn(sectorLabels, sector)) {
    throw new Error('未知行业');
  }
  if (skill && !Object.hasOwn(skillLabels, skill)) {
    throw new Error('未知技能');
  }
  const order = input.sort ?? 'recent';
  if (!['recent', 'amount', 'duration'].includes(order)) {
    throw new Error('未知排序');
  }
  const maxDuration = input.maxDuration === '' || input.maxDuration == null
    ? Infinity : Number(input.maxDuration);
  if (!(maxDuration > 0)) {
    throw new Error('工期必须为正数');
  }
  return {
    sector,
    skill,
    text: String(input.text ?? '').trim().toLocaleLowerCase(),
    sort: order,
    maxDuration,
    availableOnly: input.availableOnly !== false,
  };
}

export function selectOrders(orders, rawQuery) {
  const query = normalizeQuery(rawQuery);
  const filtered = orders.filter(order => {
    if (query.availableOnly && !order.available) return false;
    if (query.sector && order.sector !== query.sector) return false;
    if (query.skill && !order.skills.includes(query.skill)) return false;
    if (order.duration > query.maxDuration) return false;
    if (query.text && !(order.id + ' ' + order.title + ' ' + order.district)
      .toLocaleLowerCase().includes(query.text)) return false;
    return true;
  });
  const compare = {
    recent: (a, b) => b.updated - a.updated,
    amount: (a, b) => b.amount - a.amount,
    duration: (a, b) => a.duration - b.duration,
  }[query.sort];
  return filtered.sort((a, b) => compare(a, b) || a.id.localeCompare(b.id));
}

export function summarizeOrders(orders) {
  const summary = {count: orders.length, totalAmount: 0, sectors: {}};
  for (const order of orders) {
    summary.totalAmount += order.amount;
    summary.sectors[order.sector] = (summary.sectors[order.sector] ?? 0) + 1;
  }
  return summary;
}

export function validateOrderIndex(orders) {
  if (!Array.isArray(orders)) throw new Error('缺少订单列表');
  const ids = new Set();
  for (const order of orders) {
    if (typeof order.id !== 'string' || ids.has(order.id)) {
      throw new Error('订单编号重复或无效');
    }
    if (!Object.hasOwn(sectorLabels, order.sector) ||
        !Array.isArray(order.skills) ||
        order.skills.some(skill => !Object.hasOwn(skillLabels, skill))) {
      throw new Error('订单类别无效');
    }
    if (!Number.isSafeInteger(order.amount) || order.amount < 0 ||
        !Number.isSafeInteger(order.duration) || order.duration < 1 ||
        !Number.isFinite(order.updated) || typeof order.available !== 'boolean' ||
        typeof order.title !== 'string' || typeof order.district !== 'string') {
      throw new Error('订单字段无效');
    }
    ids.add(order.id);
  }
  return orders;
}
