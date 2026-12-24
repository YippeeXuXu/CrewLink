import test from 'node:test';
import assert from 'node:assert/strict';
import { UsageLedger } from '../packages/runtime/usage-ledger.mjs';
import { layoutTreemap, emptyDailySeries, heatLevel } from '../apps/desktop/usage-layout.js';
import { projectFolderName } from '../apps/desktop/presentation.js';
const owner = { kind: 'local-owner', callerId: 'owner' };

test('Batch 1 dailySeries covers 20 Monday-aligned weeks, zero fills, counts all attempts and preserves cache accounting', () => {
  const ledger = new UsageLedger(), now = new Date(2026, 11, 8, 12).getTime();
  const first = new Date(now); first.setHours(0,0,0,0); first.setDate(first.getDate() - (first.getDay() + 6) % 7 - 133);
  const add = (attemptId, createdAt, patch = {}) => ledger.recordAttempt({ attemptId, runId: 'r', createdAt, employeeId: 'a', projectId: 'p', provider: 'openai', model: 'm', status: 'provider_reported', outcome: 'succeeded', inputTokens: 10, outputTokens: 5, cachedTokens: 3, cacheWriteTokens: 2, ...patch }, owner);
  try {
    add('before-window', first.getTime() - 1);
    add('first', first.getTime());
    add('today', now);
    add('future', now + 1);
    add('failed-request', now - 10, { employeeId: null, projectId: null, status: 'unavailable', outcome: 'failed', inputTokens: null, outputTokens: null, cachedTokens: null, cacheWriteTokens: null });
    add('private', now - 20, { projectId: null, model:'another' });
    const all = ledger.summary({ now, weeks: 20 }), today = ledger.summary({ range: 'today', now, weeks: 20 }), week = ledger.summary({ range: '7d', now, weeks: 20 });
    assert.equal(all.dailySeries.length, 135);
    assert.equal(new Set(all.dailySeries.map(day => day.date)).size, 135);
    assert.equal(all.dailySeries[0].date, '2026-07-27');
    assert.equal(all.dailySeries.at(-1).date, '2026-12-08');
    assert.deepEqual(all.dailySeries[1], { date: '2026-07-28', inputTokens: 0, outputTokens: 0, cachedTokens: 0, totalTokens: 0, requestCount: 0, missingCount: 0, unreportedCount: 0 });
    assert.equal(all.dailySeries[0].totalTokens, 20);
    assert.deepEqual(all.dailySeries.find(day => day.date === '2026-12-08'), { date: '2026-12-08', inputTokens: 20, outputTokens: 10, cachedTokens: 6, totalTokens: 40, requestCount: 3, missingCount: 1, unreportedCount: 1 });
    assert.deepEqual(today.dailySeries, all.dailySeries);
    assert.deepEqual(week.dailySeries, all.dailySeries);
    assert.equal(ledger.summary({ now }).dailySeries.length, 359);
    assert.equal(today.totals.requestCount, 3); assert.equal(all.totals.requestCount, 5);
    assert.equal(today.byProject.reduce((sum, row) => sum + row.totalTokens, 0), today.totals.totalTokens);
    assert.equal(today.byProject.find(row => row.projectId === null).sharePct, 50);
    assert.deepEqual(today.byModel.map(row => [row.modelId,row.totalTokens,row.sharePct,row.requestCount,row.sourceStatus]),
      [['m',20,50,2,'mixed'],['another',20,50,1,'provider_reported']]);
    assert.equal(all.byModel.reduce((sum,row)=>sum + row.totalTokens,0), all.totals.totalTokens);
    assert.equal(today.byEmployee.find(row => row.employeeId === null).name, '未分配员工');
    assert.equal(today.byEmployee.find(row => row.employeeId === 'a').name, '已移除员工');
  } finally { ledger.close(); }
});

test('Batch 1 dailySeries handles leap days, year changes and DST without skipped or duplicate days', () => {
  const old = process.env.TZ; process.env.TZ = 'America/New_York';
  const ledger = new UsageLedger();
  try {
    for (const date of [new Date(2024, 2, 15, 12), new Date(2026, 10, 15, 12), new Date(2027, 0, 2, 12)]) {
      const days = ledger.summary({ now: date.getTime() }).dailySeries;
      assert.equal(days.length, 358 + (date.getDay() + 6) % 7); assert.equal(new Set(days.map(d => d.date)).size, days.length);
      assert.deepEqual(days, emptyDailySeries(date));
      assert.equal(ledger.summary({ now: date.getTime(), weeks: 20 }).dailySeries.length, 134 + (date.getDay() + 6) % 7);
      assert.equal(new Date(`${days[0].date}T12:00:00`).getDay(), 1);
      assert.equal(new Date(`${days.at(-1).date}T12:00:00`).getDay(), date.getDay());
      for (let i = 1; i < days.length; i++) {
        const next = new Date(`${days[i - 1].date}T12:00:00`); next.setDate(next.getDate() + 1);
        assert.equal(next.getDate(), Number(days[i].date.slice(8)));
      }
    }
    assert.ok(ledger.summary({ now: new Date(2024, 2, 15, 12).getTime() }).dailySeries.some(d => d.date === '2024-02-29'));
  } finally { ledger.close(); if (old === undefined) delete process.env.TZ; else process.env.TZ = old; }
});

test('Batch 1 treemap allocates exact token area with no overlaps or lost attribution', () => {
  for (const weights of [[60,30,10], [1], [1000000,1,1], Array.from({ length: 200 }, (_, i) => i + 1)]) {
    const rows = weights.map((totalTokens, i) => ({ employeeId: String(i), name: `员工${i}`, totalTokens }));
    const tiles = layoutTreemap([...rows, { totalTokens: 0 }, { totalTokens: -1 }, { totalTokens: NaN }], 600, 300), total = weights.reduce((a,b) => a + b);
    assert.equal(tiles.length, weights.length);
    assert.ok(Math.abs(tiles.reduce((sum, t) => sum + t.width * t.height, 0) - 180000) < .000001);
    for (const tile of tiles) {
      assert.ok(Math.abs(tile.width * tile.height / 180000 - tile.totalTokens / total) < 1e-10);
      assert.ok(tile.width > 0 && tile.height > 0 && tile.x >= 0 && tile.y >= 0);
      assert.ok(tile.x + tile.width <= 600.000001 && tile.y + tile.height <= 300.000001);
      for (const other of tiles) if (other !== tile) {
        const w = Math.min(tile.x + tile.width, other.x + other.width) - Math.max(tile.x, other.x);
        const h = Math.min(tile.y + tile.height, other.y + other.height) - Math.max(tile.y, other.y);
        assert.ok(w < 1e-8 || h < 1e-8);
      }
    }
  }
  assert.deepEqual(layoutTreemap([]), []);
  assert.deepEqual(layoutTreemap([{ totalTokens: 0 }]), []);
  assert.deepEqual([0,1,25,26,50,51,75,76,100].map(n => heatLevel(n,100)), [0,1,1,2,2,3,3,4,4]);
});

test('Batch 1 default directory suffix matches runtime sanitization on all supported path styles', () => {
  assert.equal(projectFolderName('新项目'), '新项目');
  assert.equal(projectFolderName(' ../设计:稿/ '), '-设计-稿-');
  assert.equal(projectFolderName('CON'), 'project-CON');
  assert.equal(projectFolderName('...'), 'project');
  assert.equal(projectFolderName('a'.repeat(90)).length, 80);
});

test('Batch 1 model name displays the effective provider, including disabled-account fallback', async () => {
  const { modelLabel } = await import('../apps/desktop/presentation.js');
  const data = { defaultModelConfig: { providerAccountId: 'default', modelId: 'default-model' }, providerAccounts: [
    { id: 'default', label: '默认供应商', enabled: true, manualModels: ['default-model'] },
    { id: 'custom', label: '员工供应商', enabled: true, manualModels: ['employee-model'] },
    { id: 'disabled', label: '停用供应商', enabled: false, manualModels: ['old-model'] },
  ] };
  assert.equal(modelLabel({}, data), '默认供应商 · default-model');
  assert.equal(modelLabel({ providerAccountId: 'custom', modelId: 'employee-model' }, data), '员工供应商 · employee-model');
  assert.equal(modelLabel({ providerAccountId: 'disabled', modelId: 'old-model' }, data), '默认供应商 · default-model');
  assert.equal(modelLabel({ providerAccountId: 'custom', modelId: 'removed-model' }, data), '默认供应商 · default-model');
});
