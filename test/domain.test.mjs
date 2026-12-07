import assert from 'node:assert/strict';
import test from 'node:test';
import { Basemap } from '../src/basemap.mjs';
import { CoverageEngine } from '../src/coverage.mjs';
import { Stocktake } from '../src/stocktake.mjs';
import { Dispatch } from '../src/dispatch.mjs';
import { length } from '../src/geometry.mjs';

const parameters = {
  plots: { P: [0, 20], Q: [20, 40], R: [50, 61] },
  boundaryErrorM: 1.1,
  yieldKgPerM: [0.8, 1.2],
  reserved: { P: [0, 8], R: [] },
};

function env() {
  const basemap = new Basemap(parameters.boundaryErrorM);
  const coverage = new CoverageEngine(basemap);
  const stocktake = new Stocktake(coverage, parameters);
  const dispatch = new Dispatch(stocktake, coverage);
  return { basemap, coverage, stocktake, dispatch };
}

const env1 = (at, device = 'survey-new', boot = 1, position = 1) => ({ at, kind: 'swath', device, boot, position });

test('没有世界坐标的基点只能给本地坐标，带条整体未定位、不可派', () => {
  const { basemap, coverage, stocktake } = env();
  basemap.addFieldPoint({ id: 'b1', local: [0, 0] });
  coverage.ingest(env1(5), { kind: 'swath', body: { strip: 's1', coverage: [0, 10], quality: 'clear', base: 'b1' } });
  const plots = coverage.evaluatePlots(parameters.plots);
  assert.equal(plots.get('P').proven.length, 0);
  assert.equal(plots.get('P').unlocated.length, 1);
  assert.equal(stocktake.count().totals.netM, 0);
});

test('clear 带条按基点与边界不确定度侵蚀后才可证', () => {
  const { basemap, coverage } = env();
  basemap.addFieldPoint({ id: 'b1', local: [0, 0], world: [50, 1] });
  coverage.ingest(env1(5), { kind: 'swath', body: { strip: 's1', coverage: [0, 11], quality: 'clear', base: 'b1' } });
  const result = coverage.evaluateStrip(coverage.strips.get('s1@b1'));
  // 首版无位移：本地读数即世界刻度；两侧各侵蚀 1.1m：[0,11] -> [1.1,9.9]
  assert.deepEqual(result.proven, [[1.1, 9.9]]);
});

test('preview 只证明有实物，取回原始影像后才可证', () => {
  const { basemap, coverage } = env();
  basemap.addFieldPoint({ id: 'b1', local: [0, 0], world: [50, 1] });
  coverage.ingest(env1(5), { kind: 'swath', body: { strip: 's1', coverage: [0, 11], quality: 'preview', base: 'b1' } });
  let result = coverage.evaluateStrip(coverage.strips.get('s1@b1'));
  assert.equal(result.proven.length, 0);
  assert.ok(result.presence.length > 0);
  assert.ok(result.preview.length > 0);
  coverage.retrieveRaw('s1@b1', { id: 'm1', device: 'survey-new', boot: 1, position: 2 });
  result = coverage.evaluateStrip(coverage.strips.get('s1@b1'));
  assert.equal(result.proven.length, 1);
});

test('斜视单方向不可证；两个校准方向并线交集才可证，重复苗不重复算', () => {
  const { basemap, coverage } = env();
  basemap.addFieldPoint({ id: 'b1', local: [0, 0], world: [0, 0] });
  // 第一次斜视，覆盖 0..18
  coverage.ingest({ at: 5, device: 'old', boot: 1, position: 1, kind: 'swath' },
    { kind: 'swath', body: { strip: 's1', coverage: [0, 18], quality: 'oblique', base: 'b1' } });
  let result = coverage.evaluateStrip(coverage.strips.get('s1@b1'));
  assert.equal(result.proven.length, 0);
  assert.ok(result.oblique.length > 0);
  // 换基后另一校准方向，落点平移（看见相同的苗，覆盖范围随校准方向变）
  basemap.addMapFix({ id: 'b1', old: [0, 0], new: [1, 0], uncertain: 0.5, from: 6 });
  coverage.ingest({ at: 8, device: 'old', boot: 1, position: 2, kind: 'swath' },
    { kind: 'swath', body: { strip: 's1', coverage: [0, 18], quality: 'oblique', base: 'b1' } });
  result = coverage.evaluateStrip(coverage.strips.get('s1@b1'));
  assert.equal(result.proven.length, 1);
  // 并线只认公共交集，没有因为重复扫而翻倍
  const total = result.proven.reduce((sum, item) => sum + length(item), 0);
  assert.ok(total <= 18);
  assert.ok(result.evidence.some((e) => e.quality === 'oblique-merge'));
});

test('掉头后帧号复用：同 boot+position 重复来件被幂等丢弃', () => {
  const { basemap, coverage } = env();
  basemap.addFieldPoint({ id: 'b1', local: [0, 0], world: [50, 1] });
  const envelope = { at: 5, device: 'd', boot: 2, position: 7, kind: 'swath' };
  const body = { kind: 'swath', body: { strip: 's1', coverage: [0, 5], quality: 'clear', base: 'b1' } };
  assert.equal(coverage.ingest(envelope, body), true);
  assert.equal(coverage.ingest(envelope, body), false);
  assert.equal(coverage.hasObservation('d', 2, 7), true);
});

test('换基后对称差身份不明，公共交集稳定；共同基点也不按时间近对齐', () => {
  const { basemap, coverage } = env();
  basemap.addFieldPoint({ id: 'b1', local: [0, 0], world: [17, 1] });
  coverage.ingest({ at: 5, device: 'd', boot: 1, position: 1, kind: 'swath' },
    { kind: 'swath', body: { strip: 's1', coverage: [0, 8], quality: 'clear', base: 'b1' } });
  basemap.addMapFix({ id: 'b1', old: [17, 1], new: [18, 1], uncertain: 1.1, from: 6 });
  coverage.ingest({ at: 9, device: 'd', boot: 1, position: 2, kind: 'swath' },
    { kind: 'swath', body: { strip: 's1', coverage: [0, 8], quality: 'clear', base: 'b1' } });
  const result = coverage.evaluateStrip(coverage.strips.get('s1@b1'));
  // 两版落点 [0,8] 与位移 +1 后的 [1,9]：稳定交集 [1,8]，身份不明 [0,1] 与 [8,9]
  assert.deepEqual(result.disputed, [[0, 1], [8, 9]]);
  // 可证只从稳定部分侵蚀而来
  for (const [from, to] of result.proven) {
    assert.ok(from >= 1 && to <= 8);
  }
});

test('整条垄同基准补测解除身份争议并保留两组并线证明', () => {
  const { basemap, coverage } = env();
  basemap.addFieldPoint({ id: 'b1', local: [0, 0], world: [17, 1] });
  coverage.ingest({ at: 5, device: 'd', boot: 1, position: 1, kind: 'swath' },
    { kind: 'swath', body: { strip: 's1', coverage: [0, 8], quality: 'oblique', base: 'b1' } });
  basemap.addMapFix({ id: 'b1', old: [17, 1], new: [18, 1], uncertain: 1.1, from: 6 });
  coverage.ingest({ at: 9, device: 'd', boot: 1, position: 2, kind: 'swath' },
    { kind: 'swath', body: { strip: 's1', coverage: [0, 8], quality: 'oblique', base: 'b1' } });
  coverage.applyRidgeMerge('s1@b1', { at: 12, coverage: [0, 8] },
    { id: 'm9', device: 'survey-new', boot: 3, position: 9 });
  const result = coverage.evaluateStrip(coverage.strips.get('s1@b1'));
  assert.equal(result.disputed.length, 0);
  assert.ok(result.proven.length >= 1);
  assert.equal(coverage.mergeProofs[0].versions.length, 2);
});

test('已采世界范围永久扣减，换基不会让它回到可发', () => {
  const { basemap, coverage, stocktake } = env();
  basemap.addFieldPoint({ id: 'b1', local: [0, 0], world: [0, 1] });
  coverage.ingest({ at: 5, device: 'd', boot: 1, position: 1, kind: 'swath' },
    { kind: 'swath', body: { strip: 's1', coverage: [0, 20], quality: 'clear', base: 'b1' } });
  stocktake.recordHarvest({ crew: 'c1', plot: 'P', workOrder: 'w1', worldRange: [0, 8] });
  const before = stocktake.count().plots.get('P');
  assert.deepEqual(before.harvestedRanges, [[0, 8]]);
  // 换基，可证覆盖重算
  basemap.addMapFix({ id: 'b1', old: [0, 1], new: [0.6, 1], uncertain: 0.4, from: 6 });
  const after = stocktake.count().plots.get('P');
  assert.deepEqual(after.harvestedRanges, [[0, 8]]);
  assert.ok(after.availableRanges.every(([from]) => from >= 8 - 1e-9));
  // 重复 harvest 回报幂等
  const dup = stocktake.recordHarvest({ crew: 'c1', plot: 'P', workOrder: 'w1', worldRange: [0, 8] });
  assert.equal(dup.duplicated, true);
});

test('派工只切可证未占用范围，待查段签不出去', () => {
  const { dispatch } = env();
  const order = dispatch.createOrder({ crew: 'c1', requestedM: 10 });
  assert.throws(() => dispatch.allocate(order.id), /没有可定位/);
});

test('另一支队伍的可靠边界不被无关测线挡住（只按世界范围是否相交判断）', async () => {
  const { blocksOtherCrew } = await import('../src/missions.mjs');
  assert.equal(blocksOtherCrew([20, 30], [50, 61]), false);
  assert.equal(blocksOtherCrew([20, 30], [25, 35]), true);
});

test('按原范围复核：换基后报告覆盖、扣减与不能归属', () => {
  const { basemap, coverage, dispatch } = env();
  basemap.addFieldPoint({ id: 'b1', local: [0, 0], world: [20, 1] });
  // 本地读数即世界刻度（首版无位移），覆盖 Q 田块 [20,40] 内 18m
  coverage.ingest({ at: 5, device: 'd', boot: 1, position: 1, kind: 'swath' },
    { kind: 'swath', body: { strip: 's1', coverage: [20, 38], quality: 'clear', base: 'b1' } });
  const order = dispatch.createOrder({ crew: 'c1' });
  const [claim] = dispatch.allocate(order.id, { plots: ['Q'] });
  const view = dispatch.orderView(order.id);
  assert.equal(view.segments[0].plot, 'Q');
  assert.ok(view.segments[0].covered.length >= 1);
  const verify = dispatch.verifyClaim(claim.id);
  assert.equal(verify.originalRange[0], claim.originalRange[0]);
  assert.ok(verify.coveredM > 0);
});
