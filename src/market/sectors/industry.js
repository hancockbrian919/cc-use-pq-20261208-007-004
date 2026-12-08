// 企业数字化行业专属详情：网页与数据交付的验收计划。
import {append} from '../detail.js';
import {skillLabels} from '../catalog.js';

function validatePlan(row, duration) {
  if (!Number.isInteger(row.startDay) || !Number.isInteger(row.endDay) ||
      row.startDay < 1 || row.endDay < row.startDay || row.endDay > duration ||
      !Number.isInteger(row.reviewDays) || row.reviewDays < 1) {
    throw new Error('验收计划窗口无效');
  }
}

export function renderIndustryDetail(panel, order, data) {
  if (!Array.isArray(data.acceptancePlan) || data.acceptancePlan.length < 2) {
    throw new Error('缺少数字化验收计划');
  }
  const plan = data.acceptancePlan.map(row => ({...row}));
  for (const row of plan) validatePlan(row, order.duration);
  append(panel, 'h3', '网页/数据验收计划');
  const table = append(panel, 'table', '', 'sector-industry');
  for (const row of plan) {
    const tr = append(table, 'tr', '');
    const label = row.deliverable === 'review' ? row.name
      : row.name + '（' + (skillLabels[row.deliverable] ?? row.deliverable) + '）';
    append(tr, 'th', label);
    append(tr, 'td', '第 ' + row.startDay + '–' + row.endDay + ' 天');
    append(tr, 'td', '审阅 ' + row.reviewDays + ' 天');
  }
  panel.dataset.sectorDetail = 'industry';
  panel.dataset.sectorRows = String(plan.length);
}
