// 基点与地图换基。fieldPoint 是可移动基点；mapFix 生成新版本，按观测时标生效。
// 没有 world 的基点只能给本地坐标，不能用于世界定位。
// 已采工单按当时的世界坐标承认，其扣减在 stocktake 里与本层解耦，换基不会复活已采段。

export class Basemap {
  constructor(boundaryErrorM = 0) {
    this.boundaryErrorM = boundaryErrorM;
    this.refs = new Map(); // id -> { id, versions: [{index, local, world, uncertain, validAt, fixed}] }
    this.revisions = []; // 换基流水
  }

  addFieldPoint({ id, local, world = null, time = null }) {
    if (typeof id !== 'string' || !id) throw new TypeError('fieldPoint 缺少 id');
    if (!Array.isArray(local) || local.length < 2) throw new TypeError(`基点 ${id} 缺少 local`);
    if (this.refs.has(id)) return this.refs.get(id).versions[0]; // 同一基点重复登记以首条为准
    const version = {
      index: 0, local: [...local],
      world: world ? [...world] : null,
      uncertain: 0, validAt: Number.NEGATIVE_INFINITY, fixed: false, time,
    };
    this.refs.set(id, { id, versions: [version] });
    return version;
  }

  addMapFix({ id, old: oldWorld, new: newWorld, uncertain = 0, from }) {
    const ref = this.refs.get(id);
    if (!ref) throw new Error(`mapFix 指向未知基点 ${id}`);
    const previous = ref.versions[ref.versions.length - 1];
    if (oldWorld && previous.world &&
      (Math.abs(previous.world[0] - oldWorld[0]) > 1e-6 || Math.abs(previous.world[1] - oldWorld[1]) > 1e-6)) {
      throw new Error(`mapFix 的旧参考与基点 ${id} 当前世界坐标不一致`);
    }
    if (!Number.isFinite(from)) throw new TypeError('mapFix 缺少有效观测时标 from');
    const version = {
      index: previous.index + 1,
      local: [...previous.local],
      world: [...newWorld],
      uncertain, validAt: from, fixed: true,
    };
    ref.versions.push(version);
    this.revisions.push({
      refId: id, index: version.index, from,
      old: oldWorld ? [...oldWorld] : previous.world ? [...previous.world] : null,
      next: [...newWorld], uncertain,
    });
    return version;
  }

  getReference(id) {
    return this.refs.get(id) ?? null;
  }

  /** 观测时标 at 下生效的基点版本；基点不存在或该版本无世界坐标时返回 null。 */
  resolve(id, at) {
    const ref = this.refs.get(id);
    if (!ref) return null;
    let chosen = null;
    for (const version of ref.versions) {
      if (version.validAt <= at) chosen = version;
      else break;
    }
    return chosen && chosen.world ? chosen : null;
  }

  /**
   * 本地 x 投到世界 x。
   * 覆盖区间与基点 local 同属移动基点本地系；fieldPoint 的 world 给出该本地原点
   * 首次对齐的世界位置，mapFix 的 world 变化形成累计位移。因此投影只叠加“当前世界
   * 参考相对首版的位移”，不重复叠加初始世界绝对值。
   */
  projectX(localX, refId, at) {
    const ref = this.refs.get(refId);
    if (!ref) return null;
    let chosen = null;
    for (const version of ref.versions) {
      if (version.validAt <= at) chosen = version;
      else break;
    }
    if (!chosen || !chosen.world) return null;
    const origin = ref.versions.find((version) => version.world) ?? chosen;
    const shiftX = chosen.world[0] - origin.world[0];
    return {
      x: localX + shiftX,
      version: chosen.index, uncertain: chosen.uncertain,
    };
  }

  projectInterval(interval, refId, at) {
    const a = this.projectX(interval[0], refId, at);
    const b = this.projectX(interval[1], refId, at);
    if (!a || !b) return null;
    return {
      footprint: [Math.min(a.x, b.x), Math.max(a.x, b.x)],
      version: a.version, uncertain: Math.max(a.uncertain, b.uncertain),
    };
  }

  /**
   * 用基点的全部有世界坐标版本投影同一区间，用于换基争议。
   * 每个版本各自给出 footprint；公共交集是身份稳定部分，对称差是身份不明部分。
   */
  projectAcrossVersions(interval, refId) {
    const ref = this.refs.get(refId);
    if (!ref) return [];
    const origin = ref.versions.find((version) => version.world);
    return ref.versions
      .filter((version) => version.world)
      .map((version) => {
        const shift = version.world[0] - origin.world[0];
        const x0 = interval[0] + shift;
        const x1 = interval[1] + shift;
        return {
          version: version.index,
          footprint: [Math.min(x0, x1), Math.max(x0, x1)],
          uncertain: version.uncertain,
          validAt: version.validAt,
        };
      });
  }

  /** 世界侧边界总不确定度：基点版本不确定度 + 合成台架边界误差。 */
  boundaryUncertainty(refId, at) {
    const version = this.resolve(refId, at);
    if (!version) return null;
    return version.uncertain + this.boundaryErrorM;
  }

  /** 地图版本号：累计换基次数，每次 mapFix 单调加一。 */
  latestRevisionIndex() {
    return this.revisions.length;
  }
}
