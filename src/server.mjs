// 本地 HTTP 控制面。只用 node:http，无第三方依赖。
// 支持预约飞测、地面认证（随测线命令发出）、派工、完成/复核、手机端离线包与重连同步。

import { createServer } from 'node:http';
import { FieldPhone } from './phone.mjs';

const json = (response, status, value) => {
  const body = JSON.stringify(value, null, 2);
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(body);
};

const readBody = (request) => new Promise((resolve, reject) => {
  let raw = '';
  request.on('data', (chunk) => {
    raw += chunk;
    if (raw.length > 1_048_576) reject(new Error('请求体过大'));
  });
  request.on('end', () => {
    if (!raw) return resolve({});
    try { resolve(JSON.parse(raw)); } catch (error) { reject(error); }
  });
});

export function startHttp(service, port = Number(process.env.PORT) || 8123) {
  const phones = new Map();

  const routes = [
    ['GET', /^\/state$/, () => service.state()],
    ['GET', /^\/presale$/, () => service.presale()],
    ['GET', /^\/plots$/, () => [...service.stocktake.count().plots.values()]],
    ['GET', /^\/strips$/, () =>
      [...service.coverage.strips.values()].map((entry) => service.coverage.evaluateStrip(entry))],
    ['GET', /^\/feed(?:\?afterSeq=(\d+))?$/, (match, url) =>
      service.syncFeed(Number(url.searchParams.get('afterSeq') ?? 0))],
    ['GET', /^\/missions\/options$/, () => service.startMissions().options()],
    ['GET', /^\/missions$/, () => service.startMissions().missions],
    ['POST', /^\/missions$/, async (match, url, body) => {
      const missions = service.startMissions();
      const mission = await missions.schedule(body);
      return missions.complete(mission.id, body);
    }],
    ['POST', /^\/orders$/, (match, url, body) => service.createOrder(body)],
    ['POST', /^\/orders\/([^/]+)\/allocate$/, (match, url, body) =>
      service.allocate(match[1], body)],
    ['GET', /^\/orders\/([^/]+)$/, (match) => service.order(match[1])],
    ['POST', /^\/claims\/([^/]+)\/complete$/, (match, url, body) =>
      service.dispatch.completeClaim(match[1], body)],
    ['GET', /^\/claims\/([^/]+)\/verify$/, (match) => service.verifyClaim(match[1])],
    ['POST', /^\/phones\/([^/]+)\/offline$/, (match, url, body) => {
      const crew = match[1];
      const phone = new FieldPhone(crew);
      phones.set(crew, phone);
      const claims = body.claimIds.map((id) => service.dispatch.getClaim(id)).filter(Boolean);
      return { crew, bundle: phone.goOffline(claims) };
    }],
    ['POST', /^\/phones\/([^/]+)\/report$/, (match, url, body) => {
      const phone = phones.get(match[1]);
      if (!phone) throw new Error('该现场终端没有离线包，请先 offline 领取');
      return phone.recordLocal(body);
    }],
    ['GET', /^\/phones\/([^/]+)\/local$/, (match) => phones.get(match[1]).localCollected()],
    ['POST', /^\/phones\/([^/]+)\/sync$/, async (match) => {
      const phone = phones.get(match[1]);
      if (!phone) throw new Error('该现场终端没有离线包');
      const result = await phone.sync(service.dispatch);
      phone.goOnline();
      const feed = service.syncFeed(0);
      return { ...result, revisions: feed.revisions, capacities: feed.capacities,
        duplicates: feed.duplicates };
    }],
    ['POST', /^\/sim\/advance$/, (match, url, body) => service.advance(body.to)],
    ['POST', /^\/sim\/inject$/, (match, url, body) =>
      service.inject(body.device, body.kind, body.body)],
    ['POST', /^\/sim\/([^/]+)\/(isolate|restart|drop-reply)$/, async (match, url, body) => {
      const [, device, op] = match;
      const gateway = service.gateway;
      if (op === 'isolate') return gateway.isolate(device);
      if (op === 'restart') return gateway.restart(device);
      return gateway.dropReply(device);
    }],
    ['POST', /^\/sim\/([^/]+)\/reconnect$/, (match) => service.gateway.reconnect(match[1])],
  ];

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      const body = request.method === 'POST' ? await readBody(request) : {};
      for (const [method, pattern, handler] of routes) {
        if (method !== request.method) continue;
        const match = url.pathname.match(pattern);
        if (!match) continue;
        const value = await handler(match, url, body);
        return json(response, 200, { ok: true, data: value });
      }
      json(response, 404, { ok: false, error: `没有路由 ${request.method} ${url.pathname}` });
    } catch (error) {
      json(response, 400, { ok: false, error: error.message });
    }
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      resolve({ server, port: server.address().port, close: () => new Promise((done) => server.close(done)) });
    });
  });
}
