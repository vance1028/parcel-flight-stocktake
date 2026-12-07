// 区域清点：把可证覆盖折成可采数量范围，并永久扣减现场工单的世界范围。
// 已采扣减只认 harvest 工单的 worldRange，地图换基、重算覆盖都不会让它回到可发。

import { subtractMany, union, length, clipMany, round } from './geometry.mjs';

export class Stocktake {
  constructor(coverage, parameters) {
    this.coverage = coverage;
    this.parameters = parameters;
    this.harvestLedger = []; // 已采世界范围台账（只追加）
    this.seenReports = new Set();
  }

  /** 地面终端 harvest 来件：承认其当时世界坐标证据。重复回报幂等。 */
  recordHarvest({ crew, plot, workOrder, worldRange, state = 'collected', key = null }) {
    const dedupe = key ?? `${workOrder}|${plot}|${crew}|${worldRange[0]}-${worldRange[1]}`;
    if (this.seenReports.has(dedupe)) {
      return { duplicated: true, dedupe };
    }
    this.seenReports.add(dedupe);
    const entry = {
      crew, plot, workOrder,
      worldRange: [...worldRange], state, key: dedupe,
    };
    this.harvestLedger.push(entry);
    return { duplicated: false, entry };
  }

  harvestedRanges(plot) {
    return union(this.harvestLedger
      .filter((entry) => entry.plot === plot)
      .map((entry) => entry.worldRange));
  }

  /** 每块田：总可证、已采扣减、净可派，以及按产量系数折算的公斤区间。 */
  count(plots = this.parameters.plots, claims = []) {
    const plotResults = this.coverage.evaluatePlots(plots);
    const result = new Map();
    let totals = { grossM: 0, harvestedM: 0, reservedM: 0, claimedM: 0, netM: 0, kgMin: 0, kgMax: 0 };

    for (const [plot, part] of plotResults) {
      const gross = part.proven;
      const harvested = clipMany(this.harvestedRanges(plot), part.range);
      const reserved = clipMany(this.parameters.reserved?.[plot] ?? [], part.range);
      const claimRanges = clipMany(
        claims.filter((claim) => claim.plot === plot).map((claim) => claim.range),
        part.range,
      );
      const afterHarvest = subtractMany([...gross], harvested);
      const afterReserved = subtractMany(afterHarvest, reserved);
      const available = subtractMany(afterReserved, claimRanges);
      const grossM = gross.reduce((sum, item) => sum + length(item), 0);
      const harvestedM = harvested.reduce((sum, item) => sum + length(item), 0);
      const reservedM = reserved.reduce((sum, item) => sum + length(item), 0);
      const claimedM = claimRanges.reduce((sum, item) => sum + length(item), 0);
      const netM = available.reduce((sum, item) => sum + length(item), 0);
      const [low, high] = this.parameters.yieldKgPerM;
      const row = {
        plot,
        grossRanges: gross,
        harvestedRanges: harvested,
        reservedRanges: reserved,
        claimedRanges: union(claimRanges),
        availableRanges: available,
        grossM: round(grossM), harvestedM: round(harvestedM),
        reservedM: round(reservedM), claimedM: round(claimedM), netM: round(netM),
        kg: { min: round(netM * low), max: round(netM * high) },
        disputed: part.disputed,
        unproven: part.unproven,
        unlocated: part.unlocated,
        evidence: part.evidence,
        presence: part.presence,
      };
      row.reservedM = round(reservedM);
      row.claimedM = round(claimRanges.reduce((sum, item) => sum + length(item), 0));
      result.set(plot, row);
      totals.grossM = round(totals.grossM + grossM);
      totals.harvestedM = round(totals.harvestedM + harvestedM);
      totals.reservedM = round(totals.reservedM + reservedM);
      totals.claimedM = round(totals.claimedM + claimRanges.reduce((sum, item) => sum + length(item), 0));
      totals.netM = round(totals.netM + netM);
      totals.kgMin = round(totals.kgMin + netM * low);
      totals.kgMax = round(totals.kgMax + netM * high);
    }
    return { plots: result, totals };
  }

  /** 预售口径：只反映本次已确认的可采权，以及已采、待采范围。 */
  presale(plots = this.parameters.plots, claims = []) {
    const { plots: rows, totals } = this.count(plots, claims);
    const pending = [];
    for (const [plot, row] of rows) {
      pending.push({
        plot,
        previewM: round(row.unproven.preview.reduce((s, r) => s + length(r), 0)),
        obliqueM: round(row.unproven.oblique.reduce((s, r) => s + length(r), 0)),
        maskedM: round(row.unproven.masked.reduce((s, r) => s + length(r), 0)),
        disputedM: round(row.disputed.reduce((s, r) => s + length(r), 0)),
        unlocatedCount: row.unlocated.length,
      });
    }
    return {
      confirmed: { netM: totals.netM, kg: { min: totals.kgMin, max: totals.kgMax } },
      harvestedM: totals.harvestedM,
      pending,
    };
  }
}
