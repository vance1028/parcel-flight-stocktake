// 服务装配：底图、覆盖引擎、清点、派工、测线窗口、设备网关组成一台本地服务。
// 修订事件（重复回报、迟来基点修订、新可用容量）走统一 feed，手机端重连后按游标拉取。

import { Basemap } from './basemap.mjs';
import { CoverageEngine } from './coverage.mjs';
import { Stocktake } from './stocktake.mjs';
import { Dispatch } from './dispatch.mjs';
import { MissionControl } from './missions.mjs';
import { Gateway } from './gateway.mjs';

export class FarmService {
  constructor(parameters) {
    this.parameters = parameters;
    this.basemap = new Basemap(parameters.boundaryErrorM ?? 0);
    this.coverage = new CoverageEngine(this.basemap);
    this.stocktake = new Stocktake(this.coverage, parameters);
    this.dispatch = new Dispatch(this.stocktake, this.coverage);
    this.feed = [];
    this._lastStock = null;
    // 派工层识别的重复回报同样进入修订流，供手机端重连后回查。
    this.dispatch.onDuplicate = (event) => {
      this._record({ type: 'duplicate', layer: 'dispatch', ...event });
    };
  }

  async attachGateway(address) {
    this.gateway = new Gateway(address, {
      basemap: this.basemap,
      coverage: this.coverage,
      stocktake: this.stocktake,
    });
    this.gateway.onChange((event) => {
      this._record(event);
      if (event.type === 'revision' || event.type === 'ingest') this._capacityEvent(event);
    });
    await this.gateway.connect();
    return this.gateway;
  }

  _record(event) {
    this.feed.push({ seq: this.feed.length + 1, at: Date.now(), ...event });
  }

  _capacityEvent(trigger) {
    const current = this.stocktake.count();
    const before = this._lastStock;
    this._lastStock = current.totals;
    if (!before) return;
    if (current.totals.netM > before.netM) {
      this._record({
        type: 'capacity',
        trigger: trigger.type,
        netM: current.totals.netM,
        deltaM: Math.round((current.totals.netM - before.netM) * 100) / 100,
        kg: current.totals.kg,
        note: '新的可证覆盖形成可用容量',
      });
    }
  }

  /** 订阅台架时钟推进；推完重算容量并补一条 capacity 事件。 */
  async advance(to) {
    const ingested = await this.gateway.advance(to);
    this._capacityEvent({ type: 'advance', to });
    return ingested;
  }

  async inject(device, kind, body) {
    const reply = await this.gateway.inject(device, kind, body);
    this._capacityEvent({ type: 'inject', device, kind });
    return reply;
  }

  state() {
    const stock = this.stocktake.count();
    return {
      mapRevisions: this.basemap.revisions,
      strips: [...this.coverage.strips.keys()],
      stock: stock.totals,
      plots: [...stock.plots.values()].map((row) => ({
        plot: row.plot,
        range: row.plot ? this.parameters.plots[row.plot] : null,
        grossM: row.grossM, harvestedM: row.harvestedM,
        reservedM: row.reservedM, claimedM: row.claimedM, netM: row.netM,
        kg: row.kg,
        grossRanges: row.grossRanges,
        harvestedRanges: row.harvestedRanges,
        availableRanges: row.availableRanges,
        disputed: row.disputed,
        unproven: row.unproven,
        unlocated: row.unlocated,
      })),
      missions: this.missions?.missions ?? [],
      window: this.missions?.options() ?? null,
      duplicates: this.gateway?.duplicates ?? [],
    };
  }

  presale() {
    return this.stocktake.presale(
      this.parameters.plots,
      this.dispatch.claims.map((claim) => ({ plot: claim.plot, range: claim.range })),
    );
  }

  createOrder(payload) {
    return this.dispatch.createOrder(payload);
  }

  allocate(orderId, payload) {
    const claims = this.dispatch.allocate(orderId, payload);
    this._capacityEvent({ type: 'allocate', orderId });
    return claims;
  }

  order(orderId) {
    return this.dispatch.orderView(orderId);
  }

  verifyClaim(claimId) {
    return this.dispatch.verifyClaim(claimId);
  }

  startMissions() {
    if (!this.missions) {
      this.missions = new MissionControl({
        gateway: this.gateway, coverage: this.coverage, parameters: this.parameters,
      });
    }
    return this.missions;
  }

  /** 手机端/现场端重连后拉取修订：重复回报、迟来基点修订、新可用容量。 */
  syncFeed(afterSeq = 0) {
    const events = this.feed.filter((event) => event.seq > afterSeq);
    return {
      afterSeq, cursor: this.feed.length,
      revisions: events.filter((e) => e.type === 'revision'),
      duplicates: events.filter((e) => e.type === 'duplicate'),
      capacities: events.filter((e) => e.type === 'capacity'),
      gaps: events.filter((e) => e.type === 'gap'),
      all: events,
    };
  }

  async close() {
    if (this.gateway) await this.gateway.close();
  }
}
