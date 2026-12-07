// 覆盖证明引擎。
//
// 质量门：
//   clear    连续探测、可定位 → 可证覆盖（按不确定度侵蚀边界）
//   preview  仅有机载预览，只能证明有实物；取回原始影像后才可证
//   oblique  斜视：单方向不可证；同一带条两个校准方向的并线交集才可证
//   masked   植被遮挡，既不可证也不承认可见
// 旧机只报本地坐标与视锥：基点没有世界坐标时整条带条记为 unlocated。
// 换基身份：同一带条在各基点版本下的投影，公共交集身份稳定，
//   对称差属于“有实物但相邻小段间身份不明”（disputed），不能只凭时间近对齐。

import {
  intersectAll, subtractMany, symmetricDifference, union,
  intersect, erode, clip, clipMany, length,
} from './geometry.mjs';

const stripKeyOf = (strip, base) => `${strip}@${base ?? 'world'}`;

export class CoverageEngine {
  constructor(basemap) {
    this.basemap = basemap;
    this.strips = new Map();
    this.seen = new Map(); // 设备消息去重：device|boot|position
    this.mergeProofs = []; // 整条垄同基准补测记录（两组并线证明）
  }

  _strip(strip, base, device) {
    const key = stripKeyOf(strip, base);
    let entry = this.strips.get(key);
    if (!entry && base == null) {
      // cropMark 等报文可能不带 base：同一条带只有一个已知基点时继承它。
      const candidates = [...this.strips.values()].filter((item) => item.strip === strip);
      if (candidates.length === 1) return candidates[0];
    }
    if (!entry) {
      entry = { key, strip, base, device, swaths: [], marks: [] };
      this.strips.set(key, entry);
    }
    return entry;
  }

  /** 吞入一条设备观测。返回 true 表示新数据，false 表示重复回报。 */
  ingest(envelope, body) {
    const dedupe = `${envelope.device}|${envelope.boot}|${envelope.position}`;
    if (this.seen.has(dedupe)) return false;
    this.seen.set(dedupe, envelope.at);

    if (body.kind === 'swath' || envelope.kind === 'swath') {
      const data = body.kind === 'swath' ? body.body ?? body : body;
      const quality = data.quality;
      if (!['clear', 'oblique', 'preview', 'masked'].includes(quality)) {
        throw new TypeError(`未知 swath 质量 ${quality}`);
      }
      const entry = this._strip(data.strip, data.base ?? null, envelope.device);
      entry.swaths.push({
        at: envelope.at, device: envelope.device, boot: envelope.boot,
        position: envelope.position, quality,
        coverage: [...data.coverage], rawRetrieved: false,
      });
    } else if (body.kind === 'cropMark' || envelope.kind === 'cropMark') {
      const data = body.kind === 'cropMark' ? body.body ?? body : body;
      const entry = this._strip(data.strip, data.base ?? null, envelope.device);
      entry.marks.push({
        at: envelope.at, device: envelope.device, boot: envelope.boot,
        position: envelope.position, center: [...data.center],
        error: [...(data.error ?? [0, 0])],
      });
    }
    return true;
  }

  hasObservation(device, boot, position) {
    return this.seen.has(`${device}|${boot}|${position}`);
  }

  /** 方案二：用独立边界机会取回某带条的原始影像，preview 升级为可证。 */
  retrieveRaw(stripKey, missionRef) {
    const entry = this.strips.get(stripKey);
    if (!entry) throw new Error(`未知带条 ${stripKey}`);
    for (const swath of entry.swaths) swath.rawRetrieved = true;
    entry.rawMission = missionRef;
  }

  /**
   * 方案一：把存在争议的整条垄补测成同一基准。
   * 新带条按当前基准 clear 覆盖，同时保留两组并线证明。
   * effectiveAt 是现场认证生效时标，必须晚于该基点最后一次 mapFix 的 from。
   */
  applyRidgeMerge(stripKey, { at, effectiveAt = at, coverage }, missionRef) {
    const entry = this.strips.get(stripKey);
    if (!entry) throw new Error(`未知带条 ${stripKey}`);
    if (!entry.base) throw new Error(`带条 ${stripKey} 没有基点，无法做同基准补测`);
    const version = this.basemap.resolve(entry.base, effectiveAt);
    if (!version) throw new Error(`基点 ${entry.base} 在 ${effectiveAt} 时仍无世界坐标`);
    // 整条垄补测：把该带条历史本地落点的并集，在当前基准下重新扫成一条 clear。
    // 新基准的位移会让它的世界落点包住旧版本的全部落点，旧对称差随之解除。
    const historical = union(entry.swaths.map((swath) => swath.coverage));
    const fullLocal = union([...historical, ...coverage ? [coverage] : []]);
    const mergedCoverage = [fullLocal[0][0], fullLocal[fullLocal.length - 1][1]];
    entry.swaths.push({
      at: effectiveAt, recordedAt: at, device: missionRef.device,
      boot: missionRef.boot, position: missionRef.position,
      quality: 'clear', coverage: mergedCoverage,
      rawRetrieved: true, merge: missionRef.id,
    });
    entry.mergedAt = effectiveAt;
    this.mergeProofs.push({
      mission: missionRef.id, strip: stripKey, at,
      versions: [...new Set(this._projections(entry).map((p) => p.version))],
      datumVersion: version.index,
    });
  }

  _projections(entry) {
    // 每条 swath 按观测时标下生效的基点版本投影。
    const rows = [];
    for (const swath of entry.swaths) {
      if (!entry.base) {
        rows.push({ swath, located: false });
        continue;
      }
      const projected = this.basemap.projectInterval(swath.coverage, entry.base, swath.at);
      rows.push(projected ? { swath, located: true, ...projected } : { swath, located: false });
    }
    return rows;
  }

  _markPoints(entry) {
    const points = [];
    for (const mark of entry.marks) {
      if (!entry.base) {
        points.push({ located: false, mark, local: [...mark.center] });
        continue;
      }
      const projected = this.basemap.projectX(mark.center[0], entry.base, mark.at);
      if (!projected) {
        points.push({ located: false, mark, local: [...mark.center] });
        continue;
      }
      const half = mark.error[0] ?? 0;
      points.push({
        located: true, mark, version: projected.version,
        footprint: [projected.x - half, projected.x + half],
        uncertain: projected.uncertain,
      });
    }
    return points;
  }

  /**
   * 计算一条带条的世界侧覆盖结论。
   * 返回 presence（有实物）、proven（可证）、各类未证、disputed（身份不明）、unlocated。
   */
  evaluateStrip(entry) {
    const rows = this._projections(entry);
    const unlocated = rows.filter((row) => !row.located).map((row) => ({
      strip: entry.strip, base: entry.base, device: row.swath.device,
      quality: row.swath.quality, local: [...row.swath.coverage], at: row.swath.at,
    }));
    const located = rows.filter((row) => row.located);

    // 按基准版本归并各版本下的落点（校准方向 = 观测时生效的版本）。
    const byVersion = new Map();
    for (const row of located) {
      const bucket = byVersion.get(row.version) ?? { footprints: [], swaths: [] };
      bucket.footprints.push(row.footprint);
      bucket.swaths.push(row.swath);
      byVersion.set(row.version, bucket);
    }
    const versionFootprints = [...byVersion.values()].map((bucket) => union(bucket.footprints));
    const allFootprints = union(versionFootprints.flat());

    // 身份：多版本公共交集稳定，对称差身份不明；同基准补测后争议由新基准覆盖解除。
    // stable 统一用区间数组表示，避免单区间与区间数组混用造成嵌套。
    const common = intersectAll(versionFootprints.flat());
    let stableParts = common ? [common] : [];
    let disputed = versionFootprints.length > 1
      ? symmetricDifference(versionFootprints.flat()) : [];
    if (entry.mergedAt != null) {
      const proof = this.mergeProofs.at(-1);
      const datum = byVersion.get(proof.datumVersion);
      if (datum) {
        // 地面认证已把两组基准并线（proof.versions 留证）：整条带条的历史身份
        // 对称差全部解除，各版本落点并入稳定部分，再由新基准的 clear 侵蚀出可证。
        disputed = [];
        stableParts = union([...stableParts, ...allFootprints]);
      }
    }

    const result = {
      key: entry.key, strip: entry.strip, base: entry.base,
      presence: [], proven: [], preview: [], oblique: [], masked: [],
      disputed, unlocated, evidence: [],
    };

    for (const row of located) {
      // 该扫描落在稳定区间内的部分才算身份明确（稳定区间互不重叠，分别求交后合并）。
      const stableHits = stableParts
        .map((part) => intersect(row.footprint, part))
        .filter(Boolean);
      const u = this.basemap.boundaryUncertainty(entry.base, row.swath.at);
      const note = {
        at: row.swath.at, device: row.swath.device, strip: entry.strip,
        quality: row.swath.quality, version: row.version, footprint: [...row.footprint],
      };
      if (row.swath.quality === 'masked') {
        result.masked.push(...stableHits);
        result.evidence.push({ ...note, reason: '植被遮挡，无法确认' });
        continue;
      }
      // 任何非遮挡的已定位扫描都证明有实物。
      result.presence.push(...stableHits);
      result.evidence.push({ ...note, reason: `质量 ${row.swath.quality}` });

      if (row.swath.quality === 'preview' && !row.swath.rawRetrieved) {
        result.preview.push(...stableHits);
      } else if (row.swath.quality === 'oblique') {
        // 单方向斜视先挂起，并线证明在下面统一计算。
        result.oblique.push(...stableHits);
      } else {
        // clear，或 preview 已取回原始影像：每段稳定命中按总不确定度侵蚀。
        for (const hit of stableHits) {
          const certified = erode(hit, u);
          if (certified) result.proven.push(certified);
        }
      }
    }

    // 斜视并线：同一带条至少两个校准方向（基点版本），取方向间交集再侵蚀。
    const obliqueDirections = [...byVersion.entries()]
      .filter(([, bucket]) => bucket.swaths.some((swath) => swath.quality === 'oblique'))
      .map(([version, bucket]) => ({ version, footprints: union(bucket.footprints) }));
    if (obliqueDirections.length >= 2) {
      const merged = erode(intersectAll(obliqueDirections.flatMap((d) => d.footprints)),
        this.basemap.boundaryErrorM + Math.max(
          ...obliqueDirections.map((d) => this._versionUncertainty(entry, d.version))));
      if (merged) {
        result.proven.push(merged);
        result.oblique = subtractMany(result.oblique, [merged]);
        result.disputed = subtractMany(result.disputed, [merged]);
        result.evidence.push({
          at: entry.mergedAt ?? Math.max(...entry.swaths.map((s) => s.at)),
          device: entry.device, strip: entry.strip, quality: 'oblique-merge',
          version: obliqueDirections.map((d) => d.version).join('+'),
          footprint: [...merged], reason: '两个校准方向并线，交集可证',
        });
      }
    }

    // 检测中心点：提供有实物的点证据，不构成连续全覆盖。
    for (const point of this._markPoints(entry)) {
      if (!point.located) {
        result.unlocated.push({
          strip: entry.strip, base: entry.base, device: point.mark.device,
          quality: 'cropMark', local: point.local, at: point.mark.at,
        });
        continue;
      }
      result.presence.push(point.footprint);
      result.evidence.push({
        at: point.mark.at, device: point.mark.device, strip: entry.strip,
        quality: 'cropMark', version: point.version, footprint: [...point.footprint],
        reason: '合成检测中心点，仅点证据',
      });
    }

    // 争议部分也算“有实物”，但身份不明不能进 proven。
    result.presence.push(...disputed);
    result.presence = union(result.presence);
    result.proven = union(result.proven);
    result.preview = union(result.preview);
    result.oblique = union(result.oblique);
    result.masked = union(result.masked);
    result.disputed = union(result.disputed);
    return result;
  }

  _versionUncertainty(entry, versionIndex) {
    const ref = this.basemap.getReference(entry.base);
    const version = ref?.versions.find((item) => item.index === versionIndex);
    return version ? version.uncertain : 0;
  }

  /** 汇总所有带条，按田块（世界区间）裁剪。 */
  evaluatePlots(plots) {
    const stripResults = [...this.strips.values()].map((entry) => this.evaluateStrip(entry));
    const output = new Map();
    for (const [plot, range] of Object.entries(plots)) {
      const part = {
        plot, range: [...range],
        presence: [], proven: [], disputed: [],
        unproven: { preview: [], oblique: [], masked: [] },
        unlocated: [], evidence: [],
      };
      for (const result of stripResults) {
        part.presence.push(...clipMany(result.presence, range));
        part.proven.push(...clipMany(result.proven, range));
        part.disputed.push(...clipMany(result.disputed, range));
        part.unproven.preview.push(...clipMany(result.preview, range));
        part.unproven.oblique.push(...clipMany(result.oblique, range));
        part.unproven.masked.push(...clipMany(result.masked, range));
        for (const item of result.unlocated) part.unlocated.push(item);
        for (const evidence of result.evidence) {
          if (clip(evidence.footprint, range)) part.evidence.push(evidence);
        }
      }
      part.presence = union(part.presence);
      part.proven = union(part.proven);
      part.disputed = union(part.disputed);
      part.unproven.preview = union(part.unproven.preview);
      part.unproven.oblique = union(part.unproven.oblique);
      part.unproven.masked = union(part.unproven.masked);
      output.set(plot, part);
    }
    return output;
  }

  provenLength(plots) {
    let total = 0;
    for (const part of this.evaluatePlots(plots).values()) {
      total += part.proven.reduce((sum, item) => sum + length(item), 0);
    }
    return total;
  }
}
