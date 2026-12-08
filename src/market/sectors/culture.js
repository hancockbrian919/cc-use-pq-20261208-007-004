// 文旅行业专属详情：视频与动画的交付时间安排。
import {append} from '../detail.js';
import {skillLabels} from '../catalog.js';

function validateWindow(row, duration) {
  if (!Number.isInteger(row.startDay) || !Number.isInteger(row.endDay) ||
      row.startDay < 1 || row.endDay < row.startDay || row.endDay > duration) {
    throw new Error('视频排期窗口无效');
  }
}

export function renderCultureDetail(panel, order, data) {
  if (!Array.isArray(data.mediaSchedule) || data.mediaSchedule.length < 2) {
    throw new Error('缺少文旅排期数据');
  }
  const schedule = data.mediaSchedule.map(row => ({...row}));
  for (const row of schedule) validateWindow(row, order.duration);
  append(panel, 'h3', '视频/动画交付时间安排');
  const table = append(panel, 'table', '', 'sector-culture');
  for (const row of schedule) {
    const tr = append(table, 'tr', '');
    const label = row.deliverable === 'review' ? row.name
      : row.name + '（' + (skillLabels[row.deliverable] ?? row.deliverable) + '）';
    append(tr, 'th', label);
    append(tr, 'td', '第 ' + row.startDay + '–' + row.endDay + ' 天');
  }
  panel.dataset.sectorDetail = 'culture';
  panel.dataset.sectorRows = String(schedule.length);
}
