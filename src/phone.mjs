// 移动图像终端（手机端）。断线时用本地已领范围核对采了多少；
// 回来重连后批量同步，服务端识别重复回报、迟来的基点修订和新的可用容量。

import { intersect, length, round, union } from './geometry.mjs';

export class FieldPhone {
  constructor(crew) {
    this.crew = crew;
    this.online = true;
    this.bundle = null; // 离线前领到的范围快照
    this.localReports = [];
    this.seen = new Set();
  }

  goOffline(claims) {
    this.online = false;
    this.bundle = claims.map((claim) => ({
      claimId: claim.id, plot: claim.plot,
      originalRange: [...claim.originalRange],
      range: [...claim.range],
    }));
    return this.bundle;
  }

  goOnline() {
    this.online = true;
  }

  /** 断线自查：按本地已领范围累计采了多少米，完全在本地完成。 */
  localCollected() {
    if (!this.bundle) throw new Error('没有离线已领范围快照');
    const byClaim = new Map(this.bundle.map((item) => [item.claimId, { ...item, parts: [] }]));
    for (const report of this.localReports) {
      const row = byClaim.get(report.claimId);
      if (!row) continue;
      const part = intersect(report.worldRange, row.originalRange);
      if (part) row.parts.push(part);
    }
    const segments = [...byClaim.values()].map((row) => ({
      claimId: row.claimId, plot: row.plot,
      originalRange: row.originalRange,
      collectedRanges: union(row.parts),
      collectedM: round(union(row.parts).reduce((sum, item) => sum + length(item), 0)),
      remainingM: round(length(row.originalRange) -
        union(row.parts).reduce((sum, item) => sum + length(item), 0)),
    }));
    return {
      crew: this.crew, offline: !this.online,
      segments,
      totalCollectedM: round(segments.reduce((sum, item) => sum + item.collectedM, 0)),
    };
  }

  /** 现场记一条采收（离线也能记，回来再同步）。同一报告 key 幂等。 */
  recordLocal({ claimId, workOrder, worldRange, key = null }) {
    const dedupe = key ?? `${workOrder}|${claimId}|${worldRange[0]}-${worldRange[1]}`;
    if (this.seen.has(dedupe)) return { duplicated: true, dedupe };
    this.seen.add(dedupe);
    const report = { claimId, workOrder, worldRange: [...worldRange], key: dedupe, at: Date.now() };
    this.localReports.push(report);
    return { duplicated: false, report };
  }

  /** 重连后把本地记录交给派工服务；重复回报在服务端再次被挡住。 */
  async sync(dispatch) {
    const accepted = [];
    const duplicated = [];
    const failed = [];
    // 不带本地幂等 key：把每条记录都发给服务端，由服务端台账做权威去重。
    // 本地 recordLocal 的幂等只保证手机自身不重复记账。
    for (const report of this.localReports) {
      try {
        const result = dispatch.completeClaim(report.claimId, {
          workOrder: report.workOrder, worldRange: report.worldRange, at: report.at,
        });
        (result.duplicated ? duplicated : accepted).push({ ...report, result });
      } catch (error) {
        failed.push({ ...report, error: error.message });
      }
    }
    return {
      accepted: accepted.length, duplicated: duplicated.length, failed,
      reports: [...accepted, ...duplicated],
    };
  }
}
