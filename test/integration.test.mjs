import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { start as startEquipment } from '../tools/equipment.mjs';
import { FarmService } from '../src/service.mjs';
import { FieldPhone } from '../src/phone.mjs';

const fixture = JSON.parse(await readFile(new URL('../fixtures/session.json', import.meta.url), 'utf8'));

async function boot() {
  const equipment = await startEquipment(fixture);
  const service = new FarmService(fixture.parameters);
  await service.attachGateway(equipment.address);
  return { equipment, service };
}

test('完整现场流：设备接入、清点、两种测线、派工、换基扣减与离线同步', async () => {
  const { equipment, service } = await boot();
  try {
    // 1. 推送到 t=22，全部来件到位
    const ingested = await service.advance(22);
    assert.equal(ingested.length, fixture.events.length);

    const state = service.state();
    // r0 在 t=12 换基（+1m）；s4 是斜视，s6 只有 preview，P 的 harvest 已入台账
    const P = state.plots.find((p) => p.plot === 'P');
    const Q = state.plots.find((p) => p.plot === 'Q');
    const R = state.plots.find((p) => p.plot === 'R');
    assert.equal(P.netM, 0); // 无任何可证覆盖
    assert.equal(Q.netM, 0); // 斜视单方向不可证
    assert.equal(R.netM, 0); // 仅有机载预览
    assert.deepEqual(P.harvestedRanges, [[0, 8]]); // 已采世界范围已承认
    assert.ok(Q.unproven.oblique.length >= 1 || Q.disputed.length >= 1);
    assert.ok(R.unproven.preview.length >= 1);

    // 2. 没有可证范围时派工必须被拒绝
    const order = service.createOrder({ crew: 'c9', requestedM: 30 });
    assert.throws(() => service.allocate(order.id), /没有可定位/);

    // 3. 方案二：独立边界取原图，R 变可证
    const missions = service.startMissions();
    assert.equal(missions.remaining(), 24);
    const raw = await missions.schedule({ type: 'raw', stripKey: 's6@r8' });
    // 测绘机与地面标记各自收到了实际命令
    const requests = await service.gateway.deviceRequests();
    const ops = requests.requests.map((item) => item.request.op);
    assert.ok(ops.includes('fetch-raw-imagery'));
    assert.ok(ops.includes('ground-mark-boundary'));
    missions.complete(raw.id, {});
    const state2 = service.state();
    const R2 = state2.plots.find((p) => p.plot === 'R');
    assert.ok(R2.netM > 0); // 侵蚀后仍有可派米数
    assert.equal(missions.remaining(), 10);

    // 4. 另一支队伍的 P/Q 待查不能挡住 R 的订单
    const claims = service.allocate(order.id, {});
    assert.ok(claims.every((claim) => claim.plot === 'R'));
    const view = service.order(order.id);
    assert.equal(view.segments.length, claims.length);
    for (const segment of view.segments) {
      assert.ok(segment.covered.length >= 1);
      assert.equal(segment.harvested.length, 0);
    }

    // 5. 窗口余额不足以再做整条补测（21 > 10）
    assert.equal(missions.options().ridge.feasible, false);
    assert.rejects(() => missions.schedule({ type: 'ridge', stripKey: 's4@r0' }), /返航窗口/);

    // 6. 手机断线自查 + 重连同步，重复回报被挡
    const phone = new FieldPhone('c9');
    phone.goOffline(claims);
    const range = claims[0].originalRange;
    phone.recordLocal({ claimId: claims[0].id, workOrder: 'w-9', worldRange: range });
    phone.recordLocal({ claimId: claims[0].id, workOrder: 'w-9', worldRange: range }); // 本地重复被挡
    // 模拟断线期间重发：绕过本地幂等，再放一条同内容记录，由服务端台账判定重复
    phone.localReports.push({
      claimId: claims[0].id, workOrder: 'w-9', worldRange: range,
      key: 'resend', at: Date.now(),
    });
    const local = phone.localCollected();
    assert.ok(local.totalCollectedM > 0);
    const sync = await phone.sync(service.dispatch);
    assert.equal(sync.accepted, 1);
    assert.equal(sync.duplicated, 1);
    // 服务端再收一次同样的工单范围，仍幂等
    const again = service.dispatch.completeClaim(claims[0].id, {
      workOrder: 'w-9', worldRange: range,
    });
    assert.equal(again.duplicated, true);
    // 采收已进入永久扣减，R 的净可派下降
    const R3 = service.state().plots.find((p) => p.plot === 'R');
    assert.ok(R3.harvestedM > 0);

    // 7. 迟来的基点修订：覆盖重算，已采世界扣减不复活
    const before = service.verifyClaim(claims[0].id);
    await service.inject('ground', 'mapFix', {
      id: 'r8', old: [50, 1], new: [50.6, 1], uncertain: 0.8, from: 14,
    });
    const after = service.verifyClaim(claims[0].id);
    assert.ok(after.mapRevision > before.mapRevision);
    assert.equal(after.mapRevision, before.mapRevision + 1);
    assert.ok(after.harvestedM >= before.harvestedM);
    const feed = service.syncFeed(0);
    assert.ok(feed.revisions.some((e) => e.refId === 'r8'));
    assert.ok(feed.duplicates.length >= 1);
  } finally {
    await service.close();
    await equipment.close();
  }
});

test('方案一：整条垄同基准补测解除争议，并保留两组并线证明', async () => {
  const { equipment, service } = await boot();
  try {
    await service.advance(22);
    const missions = service.startMissions();
    const ridge = await missions.schedule({ type: 'ridge', stripKey: 's4@r0' });
    missions.complete(ridge.id, { observation: { coverage: [17, 25] } });
    assert.equal(service.coverage.mergeProofs.length, 1);
    assert.ok(service.coverage.mergeProofs[0].versions.length >= 1);
    const Q = service.state().plots.find((p) => p.plot === 'Q');
    assert.ok(Q.netM > 0);
    const order = service.createOrder({ crew: 'c2' });
    const claims = service.allocate(order.id, { plots: ['Q'] });
    assert.ok(claims.length >= 1);
    // 窗口余额 24-21=3，raw 需要 14，本架次 R 取不到
    assert.equal(missions.remaining(), 3);
    assert.equal(missions.options().raw.feasible, false);
  } finally {
    await service.close();
    await equipment.close();
  }
});

test('设备断线与重启：回读补齐、gap 与帧号复用不产生重复计算', async () => {
  const { equipment, service } = await boot();
  try {
    await service.advance(10); // 收到前三条来件
    // 隔离旧测绘机后重新连接，重连不应重复入账
    await service.gateway.isolate('survey-old');
    await service.gateway.restore('survey-old');
    const loggedBefore = service.gateway.ingestLog.length;
    await service.advance(22);
    const state = service.state();
    assert.ok(state.strips.includes('s4@r0'));
    // 掉头后帧号复用：同一 device+boot+position 的旧帧再次路由，必须被去重
    const last = service.gateway.cursor.get('survey-new');
    const before = service.gateway.ingestLog.length;
    service.gateway._route({
      device: 'survey-new', boot: last.boot, position: last.position,
      at: 23, kind: 'swath',
      body: { boot: last.boot, strip: 's6', coverage: [50, 61], quality: 'preview', base: 'r8' },
    });
    assert.equal(service.gateway.ingestLog.length, before);
    const dupes = service.gateway.duplicates.filter((d) => d.device === 'survey-new');
    assert.ok(dupes.length >= 1);
    // 台架注入的全新 position 来件仍可正常入账
    const injected = await service.inject('survey-new', 'swath', {
      boot: last.boot, strip: 's7', coverage: [0, 2], quality: 'clear', base: 'r8',
    });
    assert.ok(injected.position > last.position);
  } finally {
    await service.close();
    await equipment.close();
  }
});

test('换基不复活已采；另一支队伍的可靠边界不被无关测线挡住', async () => {
  const { equipment, service } = await boot();
  try {
    await service.advance(22);
    const missions = service.startMissions();
    // 方案二先解 R，与 P/Q 的争议测线无关
    const raw = await missions.schedule({ type: 'raw', stripKey: 's6@r8' });
    missions.complete(raw.id, {});
    const crewA = service.createOrder({ crew: 'crew-A' });
    const claimsA = service.allocate(crewA.id, { plots: ['R'] });
    assert.ok(claimsA.length >= 1);

    // crew-A 采掉 R 的一部分，进入世界范围永久台账
    const [first] = claimsA;
    const part = [first.originalRange[0], Math.min(first.originalRange[0] + 2, first.originalRange[1])];
    service.dispatch.completeClaim(first.id, { workOrder: 'w-A', worldRange: part });
    const harvestedBefore = service.state().plots.find((p) => p.plot === 'R').harvestedM;
    assert.ok(harvestedBefore > 0);

    // 任意次数的迟来基点修订（链式，每次 old 匹配当前参考）后，已采世界扣减不回到可发
    const shifts = [0.6, -0.4, 0.9];
    let current = [50, 1];
    for (const shift of shifts) {
      const next = [current[0] + shift, 1];
      await service.inject('ground', 'mapFix', {
        id: 'r8', old: current, new: next, uncertain: 0.8, from: 14,
      });
      current = next;
    }
    const R = service.state().plots.find((p) => p.plot === 'R');
    assert.ok(R.harvestedRanges.some((range) =>
      range[0] <= part[0] + 1e-9 && range[1] >= part[1] - 1e-9));

    // 另一支队伍 crew-B 在 Q 等待 ridge 测线；它挡不住 crew-A 继续领 R 的剩余容量
    const crewB = service.createOrder({ crew: 'crew-B' });
    assert.throws(() => service.allocate(crewB.id, { plots: ['Q'] }), /没有可定位/);
    const moreA = service.allocate(crewA.id, { plots: ['R'] });
    assert.ok(moreA.every((claim) => claim.plot === 'R'));
  } finally {
    await service.close();
    await equipment.close();
  }
});
