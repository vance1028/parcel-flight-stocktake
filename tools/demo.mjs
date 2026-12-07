// 端到端现场演练（只使用合成地图与模拟设备）：
//   1. 接设备、推进场景时钟，看哪些段可证、哪些待查
//   2. 两种返航窗口做法各自如何改变下一张订单的可领范围
//   3. 已采世界范围在换基后仍被扣减
//   4. 手机断线自查、重连后识别重复回报、迟来基点修订与新容量

import { readFile } from 'node:fs/promises';
import { start as startEquipment } from './equipment.mjs';
import { FarmService } from '../src/service.mjs';
import { FieldPhone } from '../src/phone.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));
const line = (title) => console.log(`\n=== ${title} ===`);
const show = (service) => {
  const state = service.state();
  for (const plot of state.plots) {
    console.log(`  垄段 ${plot.plot} [${plot.range}] 可证${plot.grossM}m 已采扣减${plot.harvestedM}m ` +
      `预留${plot.reservedM}m 已签${plot.claimedM}m 净可派${plot.netM}m ${JSON.stringify(plot.kg)}kg` +
      (plot.disputed.length ? ` 身份不明${JSON.stringify(plot.disputed)}` : '') +
      (plot.unlocated.length ? ` 未定位${plot.unlocated.length}条` : '') +
      (plot.unproven.preview.length ? ` 仅预览${plot.unproven.preview.length}段` : '') +
      (plot.unproven.oblique.length ? ` 斜视待并线${plot.unproven.oblique.length}段` : ''));
  }
  console.log(`  合计净可派 ${state.stock.netM}m，预售 ${state.stock.kgMin}–${state.stock.kgMax}kg`);
};

async function freshService() {
  const equipment = await startEquipment(fixture);
  const service = new FarmService(fixture.parameters);
  await service.attachGateway(equipment.address);
  return { equipment, service };
}

// ---- 第一段：原始来件全部到达后的清点 -------------------------------------
const setup = await freshService();
const service = setup.service;
line('推进到 t=22，吸收全部合成来件');
await service.advance(22);
show(service);

line('预售口径（只含已确认可采权 + 已采/待采说明）');
console.log(JSON.stringify(service.presale(), null, 2));

line('可证覆盖的证据链（真实参考、不确定度、采样质量）');
for (const strip of service.coverage.strips.keys()) {
  const result = service.coverage.evaluateStrip(service.coverage.strips.get(strip));
  for (const evidence of result.evidence) {
    console.log(`  ${strip} t=${evidence.at} ${evidence.device} ${evidence.quality} ` +
      `v${evidence.version} 落点${JSON.stringify(evidence.footprint)} — ${evidence.reason}`);
  }
  if (result.unlocated.length) {
    console.log(`  ${strip} 含未定位来件：${JSON.stringify(result.unlocated)}`);
  }
}

line('订单 o1 只领经验证的可采范围（P 已采、Q 斜视待证、R 仅预览 → 暂无可发）');
let order;
try {
  order = service.createOrder({ crew: 'c9', requestedM: 50 });
  service.allocate(order.id, {});
} catch (error) {
  console.log(`  派工被拒绝：${error.message}`);
}

// ---- 方案二（raw）：先追回一条边界独立的原始影像 ---------------------------
line('方案二：独立边界取原图（14/24 窗口），先解 R');
const missions = service.startMissions();
const rawMission = await missions.schedule({ type: 'raw', stripKey: 's6@r8' });
missions.complete(rawMission.id, {});
console.log(`  窗口剩余 ${missions.remaining()}，任务结果：${JSON.stringify(rawMission.result)}`);
show(service);

line('R 已可证，订单 o1 领到 R 的可派部分（P/Q 的争议测线挡不住它）');
const claimsRaw = service.allocate(order.id, {});
console.log('  签出：', claimsRaw.map((c) => `${c.id} ${c.plot} ${JSON.stringify(c.range)}`));
console.log('  订单视图：', JSON.stringify(service.order(order.id), null, 2));

line('窗口还够一次方案一吗？');
console.log(`  ${JSON.stringify(missions.options())}（ridge 需 21，剩余 ${missions.remaining()}，本架次不可再做）`);
await setup.equipment.close();
await service.close();

// ---- 方案一（ridge）：整条垄同基准补测，争议小段并线证明 -------------------
const alt = await freshService();
const serviceB = alt.service;
await serviceB.advance(22);
const missionsB = serviceB.startMissions();
line('方案一：整条垄补测成同一基准（21/24 窗口），解 Q 的身份与斜视');
const ridgeMission = await missionsB.schedule({ type: 'ridge', stripKey: 's4@r0' });
missionsB.complete(ridgeMission.id, { observation: { coverage: [17, 25] } });
console.log('  并线证明：', JSON.stringify(serviceB.coverage.mergeProofs, null, 2));
show(serviceB);
const orderB = serviceB.createOrder({ crew: 'c2', requestedM: 6 });
const claimsB = serviceB.allocate(orderB.id, { plots: ['Q'] });
console.log('  签出：', claimsB.map((c) => `${c.id} ${c.plot} ${JSON.stringify(c.range)}`));
console.log(`  窗口剩余 ${missionsB.remaining()}，raw 需 ${missionsB.window.independent} → R 本架次取不到`);

// ---- 迟来的基点修订 + 已采不复活 ------------------------------------------
line('迟来基点修订：r8 世界参考平移，覆盖重算但已采世界扣减不变');
const before = serviceB.verifyClaim(claimsB[0].id);
await serviceB.inject('ground', 'mapFix', {
  id: 'r8', old: [50, 1], new: [50.6, 1], uncertain: 0.8, from: 14,
});
const after = serviceB.state();
const r = after.plots.find((p) => p.plot === 'R');
console.log(`  R 可证区间修订为 ${JSON.stringify(r.grossRanges)}；P 已采台账仍为 ${JSON.stringify(r.harvestedRanges)}`);
const verify = serviceB.verifyClaim(claimsB[0].id);
console.log('  按原范围复核：', JSON.stringify(verify, null, 2));
console.log(`  地图版本 ${before.mapRevision} → ${verify.mapRevision}，已采M ${before.harvestedM} → ${verify.harvestedM}`);

// ---- 手机端断线自查与重连同步 ---------------------------------------------
line('手机端断线：本地核对已领范围采了多少');
const phone = new FieldPhone('c2');
phone.goOffline(claimsB);
phone.recordLocal({ claimId: claimsB[0].id, workOrder: 'w-1', worldRange: claimsB[0].originalRange });
console.log('  断线自查：', JSON.stringify(phone.localCollected(), null, 2));
line('同一条采收重复记录（本地幂等 + 服务端再挡一次）');
console.log('  本地重复：', JSON.stringify(phone.recordLocal({
  claimId: claimsB[0].id, workOrder: 'w-1', worldRange: claimsB[0].originalRange,
})));
const sync = await phone.sync(serviceB.dispatch);
console.log('  重连同步：', JSON.stringify({ accepted: sync.accepted, duplicated: sync.duplicated, failed: sync.failed }));

line('回来后看到的修订流：重复回报 / 基点修订 / 新可用容量');
console.log(JSON.stringify(serviceB.syncFeed(0).all.map(({ seq, type, ...rest }) => ({ seq, type, ...rest })), null, 2));

line('最终订单查询：同一订单领到哪几段、覆盖/扣减/不能归属');
console.log(JSON.stringify(serviceB.order(orderB.id), null, 2));

await alt.equipment.close();
await serviceB.close();
line('演练完成');
