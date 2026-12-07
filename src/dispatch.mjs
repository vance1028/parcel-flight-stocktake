// 实物派工：订单、可派小段签出、采收队工单与按原范围复核。
// 签出只从当前可证且未被占用/扣减的世界范围里切；已领范围按签出时的原始范围复核，
// 后续换基只影响“还剩多少被覆盖”，不会改变已采世界扣减。

import { intersect, length, subtractMany, union, round, clipMany } from './geometry.mjs';

let sequence = 0;
const nextId = (prefix) => `${prefix}${(++sequence).toString(36)}${Date.now().toString(36).slice(-4)}`;

export class Dispatch {
  constructor(stocktake, coverage) {
    this.stocktake = stocktake;
    this.coverage = coverage;
    this.orders = new Map();
    this.claims = []; // 已签出的物理垄段
    this.workReports = [];
    this._seenReports = new Set();
    this.duplicateReports = []; // 派工层识别的重复回报
  }

  createOrder({ crew, requestedM = null, plots = null, note = null } = {}) {
    const order = {
      id: nextId('o-'), crew, createdAt: Date.now(), note,
      requestedM, plotFilter: plots, claims: [], status: 'open',
    };
    this.orders.set(order.id, order);
    return order;
  }

  _available() {
    return this.stocktake.count(
      this.stocktake.parameters.plots,
      this.claims.map((claim) => ({ plot: claim.plot, range: claim.range })),
    );
  }

  /**
   * 给订单签出可派小段。每段必须整部落当前可证范围内；同一块内按米贪婪切分。
   * 返回实际签出的 claim 列表；无可派范围时抛错，避免把待查段发给采收队。
   */
  allocate(orderId, { requestedM = null, plots = null } = {}) {
    const order = this.orders.get(orderId);
    if (!order) throw new Error(`未知订单 ${orderId}`);
    if (order.status !== 'open') throw new Error(`订单 ${orderId} 已 ${order.status}`);
    const target = requestedM ?? order.requestedM;
    const filter = plots ?? order.plotFilter;
    const snapshot = this._available();
    const allocated = [];
    let remaining = target;

    for (const [plot, row] of snapshot.plots) {
      if (filter && !filter.includes(plot)) continue;
      if (target != null && remaining <= 1e-9) break;
      for (const interval of row.availableRanges) {
        if (target == null) {
          allocated.push(this._claim(order, plot, interval));
          continue;
        }
        if (remaining <= 1e-9) break;
        const take = Math.min(length(interval), remaining);
        if (take <= 0) continue;
        allocated.push(this._claim(order, plot, [interval[0], round(interval[0] + take)]));
        remaining = round(remaining - take);
      }
    }
    if (!allocated.length) {
      throw new Error('没有可定位且未重复计算的可证范围可签出（待查段不能派工）');
    }
    order.claims.push(...allocated.map((claim) => claim.id));
    return allocated;
  }

  _claim(order, plot, range) {
    const claim = {
      id: nextId('c-'), orderId: order.id, crew: order.crew,
      plot, range: [...range], originalRange: [...range],
      issuedAt: Date.now(), status: 'issued',
    };
    this.claims.push(claim);
    return claim;
  }

  getClaim(claimId) {
    return this.claims.find((claim) => claim.id === claimId) ?? null;
  }

  orderView(orderId) {
    const order = this.orders.get(orderId);
    if (!order) throw new Error(`未知订单 ${orderId}`);
    const current = this.stocktake.count(
      this.stocktake.parameters.plots,
      this.claims
        .filter((claim) => claim.orderId !== orderId)
        .map((claim) => ({ plot: claim.plot, range: claim.range })),
    );
    const segments = [];
    for (const claim of this.claims.filter((item) => item.orderId === orderId)) {
      const plot = current.plots.get(claim.plot);
      // 按签出时的原始范围复核落在哪些当前区域。
      const original = claim.originalRange;
      const coveredNow = clipMany(plot.grossRanges, original);
      const harvestedNow = clipMany(plot.harvestedRanges, original);
      const disputedNow = clipMany(plot.disputed, original);
      const unprovenNow = union([
        ...clipMany(plot.unproven.preview, original),
        ...clipMany(plot.unproven.oblique, original),
        ...clipMany(plot.unproven.masked, original),
      ]);
      const unattributed = subtractMany([original], union([
        ...coveredNow, ...disputedNow, ...unprovenNow,
      ]));
      const ownReports = this.workReports.filter((report) => report.claimId === claim.id);
      const collectedM = round(ownReports.reduce((sum, report) =>
        sum + length(intersect(report.worldRange, original) ?? [0, 0]), 0));
      segments.push({
        claimId: claim.id, plot: claim.plot,
        range: claim.range, originalRange: original, status: claim.status,
        covered: coveredNow,
        harvested: harvestedNow,
        disputed: disputedNow,
        unproven: unprovenNow,
        unattributed,
        collectedM,
      });
    }
    return {
      orderId: order.id, crew: order.crew, status: order.status, note: order.note,
      segments,
      collectedM: round(segments.reduce((sum, item) => sum + item.collectedM, 0)),
    };
  }

  /**
   * 采收完成回报。worldRange 是地面工单世界范围，进入永久扣减台账。
   * 重复回报（同 key 或同工单同范围）被识别且不会二次扣减。
   */
  completeClaim(claimId, { workOrder, worldRange, key = null, at = Date.now() } = {}) {
    const claim = this.getClaim(claimId);
    if (!claim) throw new Error(`未知垄段签出 ${claimId}`);
    if (!intersect(worldRange, claim.originalRange)) {
      throw new Error('回报世界范围与该垄段签出范围不相交，拒绝归因');
    }
    const dedupe = key ?? `${workOrder}|${claimId}|${worldRange[0]}-${worldRange[1]}`;
    if (this._seenReports.has(dedupe)) {
      const event = { at: Date.now(), claimId, workOrder, worldRange: [...worldRange], dedupe };
      this.duplicateReports.push(event);
      this.onDuplicate?.(event);
      return { duplicated: true, dedupe, claim };
    }
    this._seenReports.add(dedupe);
    const ledger = this.stocktake.recordHarvest({
      crew: claim.crew, plot: claim.plot, workOrder, worldRange,
      state: 'collected', key: dedupe,
    });
    const report = {
      id: nextId('h-'), claimId, workOrder, worldRange: [...worldRange],
      at, ledgerKey: ledger.entry?.key ?? dedupe,
    };
    this.workReports.push(report);
    const fullyCollected = length(intersect(
      this.stocktake.harvestedRanges(claim.plot), claim.originalRange,
    ) ?? [0, 0]) + 1e-9 >= length(claim.originalRange);
    if (fullyCollected) claim.status = 'collected';
    return { duplicated: false, report, claim, claimStatus: claim.status };
  }

  /**
   * 按原来范围复核：重测/换基后，核对已领垄段当前的覆盖、扣减与不能归属部分。
   * 已采扣减保持来自现场工单的世界范围，新地图版本不会让它回到可发。
   */
  verifyClaim(claimId) {
    const claim = this.getClaim(claimId);
    if (!claim) throw new Error(`未知垄段签出 ${claimId}`);
    const view = this.orderView(claim.orderId);
    const segment = view.segments.find((item) => item.claimId === claimId);
    return {
      claimId, plot: claim.plot,
      originalRange: claim.originalRange,
      coveredM: round(segment.covered.reduce((s, r) => s + length(r), 0)),
      harvestedM: round(segment.harvested.reduce((s, r) => s + length(r), 0)),
      disputedM: round(segment.disputed.reduce((s, r) => s + length(r), 0)),
      unprovenM: round(segment.unproven.reduce((s, r) => s + length(r), 0)),
      unattributedM: round(segment.unattributed.reduce((s, r) => s + length(r), 0)),
      collectedM: segment.collectedM,
      mapRevision: this.coverage.basemap.latestRevisionIndex(),
      note: '已采世界范围扣减为永久台账；换基只改变当前覆盖解释。',
    };
  }

  closeOrder(orderId) {
    const order = this.orders.get(orderId);
    if (!order) throw new Error(`未知订单 ${orderId}`);
    order.status = 'closed';
    return order;
  }
}
