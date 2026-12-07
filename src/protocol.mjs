// 模拟设备/控制端客户端。复用台架的编解码，覆盖 line、binary（2 字节大端长度）、udp。
// 命令靠 id 关联确认；观测报文不带 id，通过事件回调上抛。

import { createConnection } from 'node:net';
import { createSocket } from 'node:dgram';
import { once } from 'node:events';
import { encode, reader } from '../tools/equipment.mjs';

const host = '127.0.0.1';

export async function openDevice(address, {
  onObservation = null, onOnline = null, onError = null, onClose = null,
} = {}) {
  const { port, wire } = address;
  const pending = new Map();
  const onlineWaiters = [];
  const observations = [];
  let seq = 0;
  let socket;
  let closer;

  function handle(message) {
    if (message.type === 'online') {
      // udp listen 的 online 不带原 id（台架行为），用一次性等待承接；
      // TCP hello 的 online 带 id，直接兑现对应命令。
      if (message.id && pending.has(message.id)) {
        const { resolve, timer } = pending.get(message.id);
        clearTimeout(timer);
        pending.delete(message.id);
        resolve(message);
      }
      onlineWaiters.splice(0).forEach((resolve) => resolve(message));
      onOnline?.(message);
      return;
    }
    // accepted/read/invalid 等带 id 回执。
    if (message.id && pending.has(message.id)) {
      const { resolve, timer } = pending.get(message.id);
      clearTimeout(timer);
      pending.delete(message.id);
      resolve(message);
    }
    if (message.kind) {
      observations.push(message);
      onObservation?.(message);
      return;
    }
    // 场景控制端的回执不带命令 id，按 FIFO 兑现最早的待确认命令。
    if (!message.id && pending.size > 0) {
      const oldestId = pending.keys().next().value;
      const { resolve, timer } = pending.get(oldestId);
      clearTimeout(timer);
      pending.delete(oldestId);
      resolve({ ...message, id: oldestId });
      return;
    }
    if (message.id && pending.has(message.id)) {
      const { resolve, timer } = pending.get(message.id);
      clearTimeout(timer);
      pending.delete(message.id);
      resolve(message);
    }
  }

  function send(message) {
    const buffer = encode(message, wire);
    if (wire === 'udp') socket.send(buffer, port, host);
    else socket.write(buffer);
  }

  if (wire === 'udp') {
    socket = createSocket('udp4');
    await new Promise((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(0, host, resolve);
    });
    socket.on('message', reader('udp', handle));
    closer = () => new Promise((done) => socket.close(done));
  } else {
    socket = createConnection({ port, host });
    await once(socket, 'connect');
    socket.on('data', reader(wire, handle));
    socket.on('error', (error) => onError?.(error));
    socket.on('close', () => onClose?.());
    closer = () => new Promise((done) => {
      socket.end(() => done());
      socket.destroy();
    });
  }

  return {
    wire, port,
    async request(message, timeoutMs = 2000) {
      const id = message.id ?? `cmd-${process.pid}-${(++seq).toString(36)}`;
      const reply = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`设备命令 ${id} 超时未确认`));
        }, timeoutMs);
        pending.set(id, { resolve, reject, timer });
      });
      send({ ...message, id });
      return reply;
    },
    /** 订阅；udp 需要先 listen 才能收观测，TCP 发 hello。 */
    subscribe() {
      if (wire === 'udp') {
        const waiter = new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            const index = onlineWaiters.indexOf(resolve);
            if (index >= 0) onlineWaiters.splice(index, 1);
            reject(new Error('udp listen 未收到 online'));
          }, 2000);
          onlineWaiters.push((message) => { clearTimeout(timer); resolve(message); });
        });
        send({ op: 'listen', id: `listen-${process.pid}-${(++seq).toString(36)}` });
        return waiter;
      }
      return this.request({ op: 'hello' });
    },
    /** 按启动周期和位置回读保留来件；gap=true 表示中间有缺口。 */
    read({ boot = null, after = 0 } = {}) {
      return this.request({ op: 'read', ...(boot == null ? {} : { boot }), after });
    },
    bufferedObservations() {
      return [...observations];
    },
    drainObservations() {
      return observations.splice(0, observations.length);
    },
    close: closer,
  };
}

export async function openController(port) {
  const client = await openDevice({ port, wire: 'line' });
  return {
    ...client,
    // 场景控制端不是设备，没有 hello/listen 握手，无需订阅。
    subscribe: async () => null,
    advance(to) {
      return client.request({ op: 'advance', to });
    },
    inject(device, kind, body) {
      return client.request({ op: 'inject', device, kind, body });
    },
    isolate(device) {
      return client.request({ op: 'isolate', device });
    },
    connect(device) {
      return client.request({ op: 'connect', device });
    },
    restart(device) {
      return client.request({ op: 'restart', device });
    },
    dropReply(device) {
      return client.request({ op: 'drop-reply', device });
    },
    requests() {
      return client.request({ op: 'requests' });
    },
  };
}
