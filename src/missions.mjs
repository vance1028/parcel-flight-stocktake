// 预约飞测与电池返航窗口。
// 同一观察设备和返航窗口被两种做法共享，先采哪一片会改变下一张订单的实际可领范围：
//   ridge 整条垄同基准补测（21）：解除相邻小段的身份争议，保留两组并线证明
//   raw   独立边界取原图（14）：把一条 preview 带条直接签出，争议小段继续待查

import { intersect } from './geometry.mjs';

let missionSeq = 0;

export class MissionControl {
  constructor({ gateway, coverage, parameters }) {
    this.gateway = gateway;
    this.coverage = coverage;
    this.window = parameters.energyWindow;
    this.missions = [];
    this.consumed = 0;
    this.feed = [];
  }

  remaining() {
    return this.window.usable - this.consumed;
  }

  /** 从系统安排一条新测线：先向测绘机和地面标记各发一条实际命令。 */
  async schedule({ type, stripKey, device = 'survey-new', coverageRange = null, at = null }) {
    const cost = type === 'ridge' ? this.window.big : this.window.independent;
    if (cost > this.remaining()) {
      throw new Error(`返航窗口剩余 ${this.remaining()}，不足以执行 ${type}（需 ${cost}）`);
    }
    const entry = this.coverage.strips.get(stripKey);
    if (!entry) throw new Error(`未知带条 ${stripKey}`);

    const id = `m-${++missionSeq}`;
    // 测线在返航窗口内执行；生效时标取窗口推进后的场景时钟，保证晚于已有 mapFix。
    const effectiveAt = Math.max(this.window.at, ...this.coverage.basemap.revisions
      .filter((revision) => entry.base && revision.refId === entry.base)
      .map((revision) => revision.from), 0) + this.consumed + 1;
    const mission = {
      id, type, stripKey, device, cost,
      at: at ?? effectiveAt,
      status: 'scheduled', commands: [], result: null,
    };
    this.missions.push(mission);

    // 测绘机命令与地面标记命令各自确认（台架只确认接收，观测单独回来）。
    const survey = await this.gateway._device(device);
    if (!survey) throw new Error(`观察设备 ${device} 未接入`);
    mission.commands.push(await survey.request({
      op: type === 'ridge' ? 'fly-ridge-resurvey' : 'fetch-raw-imagery',
      strip: entry.strip, base: entry.base,
    }));
    const ground = await this.gateway._device('ground');
    if (ground) {
      mission.commands.push(await ground.request({
        op: type === 'ridge' ? 'ground-certify-datum' : 'ground-mark-boundary',
        base: entry.base,
      }));
    }
    mission.status = 'flown';
    this.consumed += cost;
    this.feed.push({ type: 'mission', mission: id, kind: type, stripKey, cost, at: mission.at });
    return mission;
  }

  /**
   * 完成测线并合成结果。
   * ridge：以当前基准把整条带条补测为 clear，保留并线证明；
   * raw：取回该带条原始影像，preview 升级为可证。
   */
  complete(missionId, { observation } = {}) {
    const mission = this.missions.find((item) => item.id === missionId);
    if (!mission) throw new Error(`未知测线 ${missionId}`);
    if (mission.status !== 'flown') throw new Error(`测线 ${missionId} 状态为 ${mission.status}`);
    const entry = this.coverage.strips.get(mission.stripKey);
    const ref = {
      id: mission.id, device: mission.device,
      boot: this.gateway.cursor.get(mission.device)?.boot ?? 0,
      position: (this.gateway.cursor.get(mission.device)?.position ?? 0) + 1,
    };

    if (mission.type === 'ridge') {
      const range = observation?.coverage
        ?? this._latestCoverage(entry)
        ?? (() => { throw new Error('整条补测缺少覆盖区间'); })();
      this.coverage.applyRidgeMerge(mission.stripKey,
        { at: mission.at, effectiveAt: mission.at, coverage: range }, ref);
      mission.result = { kind: 'ridge-merge', coverage: range,
        proof: this.coverage.mergeProofs.at(-1) };
    } else {
      this.coverage.retrieveRaw(mission.stripKey, ref);
      mission.result = { kind: 'raw-retrieved',
        coverage: this._latestCoverage(entry) };
    }
    mission.status = 'completed';
    this.feed.push({ type: 'mission-complete', mission: missionId, result: mission.result });
    return mission;
  }

  _latestCoverage(entry) {
    const swath = [...entry.swaths].reverse().find((item) => item.coverage);
    return swath ? [...swath.coverage] : null;
  }

  /** 下一张订单前还能做什么：窗口约束直接决定可领范围。 */
  options() {
    const left = this.remaining();
    return {
      remaining: left,
      ridge: { cost: this.window.big, feasible: this.window.big <= left },
      raw: { cost: this.window.independent, feasible: this.window.independent <= left },
      independentPurpose: this.window.independentPurpose,
    };
  }
}

export function blocksOtherCrew(orderRanges, otherCrewBoundary) {
  // 另一支队伍已有可靠边界时，无关测线不该挡住：仅世界范围真正相交才算相关。
  return Boolean(intersect(orderRanges, otherCrewBoundary));
}
