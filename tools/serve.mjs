// 本地一键启动：模拟设备台架 + 业务服务 + HTTP 控制面。
// 用法：node tools/serve.mjs [fixture路径]，第一行打印台架与 HTTP 地址。

import { readFile } from 'node:fs/promises';
import { start as startEquipment } from './equipment.mjs';
import { FarmService } from '../src/service.mjs';
import { startHttp } from '../src/server.mjs';

const fixturePath = process.argv[2] || new URL('../fixtures/session.json', import.meta.url);
const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));

const equipment = await startEquipment(fixture);
const service = new FarmService(fixture.parameters);
await service.attachGateway(equipment.address);
const http = await startHttp(service);

process.stdout.write(JSON.stringify({
  equipment: equipment.address,
  http: { port: http.port, base: `http://127.0.0.1:${http.port}` },
}, null, 2) + '\n');

const shutdown = async () => {
  await http.close().catch(() => {});
  await service.close().catch(() => {});
  await equipment.close().catch(() => {});
  process.exit(0);
};
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
