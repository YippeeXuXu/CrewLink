// Binary treemap: split the sorted weights near half along the longest edge.
// The entire rectangle is allocated; no minimum tile size distorts token shares.
export function layoutTreemap(rows, width = 600, height = 300) {
  const items = rows.filter(row => Number.isFinite(row.totalTokens) && row.totalTokens > 0).map(row => ({ ...row })).sort((a, b) => b.totalTokens - a.totalTokens);
  const total = items.reduce((n, row) => n + row.totalTokens, 0), output = [];
  function split(list, sum, x, y, w, h) {
    if (list.length === 1) { output.push({ ...list[0], x, y, width: w, height: h, sharePct: list[0].totalTokens / total * 100 }); return; }
    let index = 1, weight = list[0].totalTokens;
    while (index < list.length - 1 && Math.abs(weight + list[index].totalTokens - sum / 2) < Math.abs(weight - sum / 2)) weight += list[index++].totalTokens;
    const ratio = weight / sum;
    if (w >= h) { split(list.slice(0, index), weight, x, y, w * ratio, h); split(list.slice(index), sum - weight, x + w * ratio, y, w * (1 - ratio), h); }
    else { split(list.slice(0, index), weight, x, y, w, h * ratio); split(list.slice(index), sum - weight, x, y + h * ratio, w, h * (1 - ratio)); }
  }
  if (items.length && width > 0 && height > 0) split(items, total, 0, 0, width, height);
  return output;
}
export { usageCalendar as emptyDailySeries } from '../../packages/shared/usage-calendar.js';
export function heatLevel(value, max) { return value > 0 ? Math.min(4, Math.max(1, Math.ceil(value / Math.max(1, max) * 4))) : 0; }
