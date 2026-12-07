// 本地设备接入网关：连上台架各设备，处理订阅、断线重连、按代次回读与缺口标记，
// 把 fieldPoint/mapFix/swath/cropMark 喂给底图与覆盖引擎，harvest 交给清点台账。
// 设备 position 不能跨设备推断顺序；同设备靠 boot+position 去重，帧号复用也不会重复计算。

import { openDevice, openController } from './protocol.mjs';

export class Gateway {
  constructor(address, { basemap, coverage, stocktake }) {
    this.address = address;
    this.basemap = basemap;
    this.coverage = coverage;
    this.stocktake = stocktake;
    this.clients = new Map();
    this.cursor = new Map(); // device -> { boot, position }
    this.duplicates = [];
    this.ingestLog = [];
    this.feedListeners = [];
    this._online = false;
  }

  onChange(listener) {
    this.feedListeners.push(listener);
    return () => {
      this.feedListeners = this.feedListeners.filter((item) => item !== listener);
    };
  }

  _emit(event) {
    for (const listener of this.feedListeners) {
      try { listener(event); } catch { /* 监听器失败不影响接入 */ }
    }
  }

  async connect() {
    this.controller = await openController(this.address.controller);
    for (const [device, endpoint] of Object.entries(this.address.devices)) {
      await this._connectDevice(device, endpoint);
    }
    this._online = true;
  }

  async _connectDevice(device, endpoint = this.address.devices[device]) {
    const client = await openDevice(endpoint, {
      onObservation: (message) => this._route(message),
      onClose: () => {
        // 台架侧断开（如 drop-reply、isolate）后标记失效，下条命令前自动重连。
        if (this.clients.get(device) === client) this.clients.delete(device);
      },
      onError: () => {
        if (this.clients.get(device) === client) this.clients.delete(device);
      },
    });
    this.clients.set(device, client);
    await client.subscribe();
    // 重连后用 read 补齐保留窗口内的来件；gap 如实记录，不假装连续。
    const last = this.cursor.get(device);
    if (last) {
      const reply = await client.read({ boot: last.boot, after: last.position });
      if (reply.gap) {
        this._emit({ type: 'gap', device, boot: reply.boot, at: Date.now(),
          note: '设备保留窗口外存在缺口，需要现场补测' });
      }
      for (const notice of reply.notice ?? []) this._route(notice);
    }
    return client;
  }

  /** 取设备客户端；若连接已静默失效则先重连。 */
  async _device(device) {
    let client = this.clients.get(device);
    if (!client) client = await this._connectDevice(device);
    return client;
  }

  async reconnect(device) {
    const old = this.clients.get(device);
    if (old) await old.close();
    this.clients.delete(device);
    return this._connectDevice(device);
  }

  _route(message) {
    const { device, boot, position, at, kind, body } = message;
    const last = this.cursor.get(device);
    if (last && boot === last.boot && position <= last.position) {
      // 同代次旧位置：重传/回读来件，幂等丢弃，登记重复回报。
      this.duplicates.push({ device, boot, position, at, kind });
      this._emit({ type: 'duplicate', device, boot, position, kind, at });
      return;
    }
    this.cursor.set(device, { boot, position });
    const envelope = { device, boot, position, at, kind };

    if (kind === 'fieldPoint') {
      this.basemap.addFieldPoint(body);
    } else if (kind === 'mapFix') {
      this.basemap.addMapFix(body);
      this._emit({ type: 'revision', refId: body.id, from: body.from,
        new: body.new, uncertain: body.uncertain, at });
    } else if (kind === 'harvest') {
      const result = this.stocktake.recordHarvest(body);
      if (result.duplicated) {
        this.duplicates.push({ device, boot, position, at, kind, dedupe: result.dedupe });
        this._emit({ type: 'duplicate', device, kind, dedupe: result.dedupe, at });
        return;
      }
    } else if (kind === 'swath' || kind === 'cropMark') {
      const isNew = this.coverage.ingest(envelope, { kind, body });
      if (!isNew) {
        this.duplicates.push({ device, boot, position, at, kind });
        this._emit({ type: 'duplicate', device, boot, position, kind, at });
        return;
      }
    } else {
      // 未知来件保留原始记录但不产生业务去向。
    }
    this.ingestLog.push({ ...envelope, accepted: true });
    this._emit({ type: 'ingest', ...envelope });
  }

  /** 推进场景时钟，台架按 at 推送已有观测；返回本网关收到的新来件。 */
  async advance(to) {
    const before = this.ingestLog.length;
    await this.controller.advance(to);
    await new Promise((resolve) => setImmediate(resolve));
    return this.ingestLog.slice(before);
  }

  /** 现场新送来的原始来件（经控制端注入）。 */
  async inject(device, kind, body) {
    const reply = await this.controller.inject(device, kind, body);
    await new Promise((resolve) => setImmediate(resolve));
    // 若该设备的传输连接已静默失效（观测没送达），重连并按代次回读补齐。
    const last = this.cursor.get(device);
    if (last && reply.boot === last.boot && reply.position > last.position) {
      await this.reconnect(device);
    }
    return reply;
  }
  async isolate(device) { return this.controller.isolate(device); }
  async restore(device) {
    await this.controller.connect(device);
    return this.reconnect(device);
  }
  async restart(device) {
    await this.controller.restart(device);
    return this.reconnect(device);
  }
  async dropReply(device) { return this.controller.dropReply(device); }
  async deviceRequests() { return this.controller.requests(); }

  async close() {
    for (const client of this.clients.values()) await client.close().catch(() => {});
    if (this.controller) await this.controller.close().catch(() => {});
    this._online = false;
  }
}
