# 清点与派工领域规则

业务层全部在 `src/`，只用 Node 内置库，设备侧复用 `tools/equipment.mjs` 的三种线路（line / binary / udp）。

## 模块

| 文件 | 职责 |
| --- | --- |
| `geometry.mjs` | 一维垄向区间运算：并集、交集、扣减、对称差、按不确定度侵蚀 |
| `basemap.mjs` | 移动基点与地图换基。`fieldPoint` 建基点，`mapFix` 生成按观测时标生效的新版本 |
| `coverage.mjs` | 覆盖证明引擎。质量门、斜视并线、换基身份争议、重复去重 |
| `stocktake.mjs` | 区域清点。可证米数折公斤、已采世界范围永久扣减、预售口径 |
| `dispatch.mjs` | 订单与物理垄段签出、采收回报、按原始范围复核 |
| `missions.mjs` | 预约飞测与返航窗口。整条重测（21）与独立取原图（14）互斥共享 24 |
| `gateway.mjs` | 设备接入网关。订阅、断线重连、按 boot+position 回读去重、gap 标记 |
| `protocol.mjs` | line/binary/udp 客户端与场景控制端客户端 |
| `phone.mjs` | 移动图像终端离线包：断线自查、重连批量同步 |
| `service.mjs` | 装配以上模块，维护修订流（重复回报、基点修订、新可用容量、gap） |
| `server.mjs` | 本地 HTTP 控制面（node:http） |

## 定位与换基

- 沟边基点随测量车移动，没有统一固定编号；`fieldPoint` 可以只有本地坐标，此时关联带条记为 `unlocated`，不能形成可派数量。
- `mapFix` 给出同一基点的前后世界参考、不确定度和有效观测时标 `from`。投影只叠加“当前参考相对首版的累计位移”，本地读数本身保持原刻度，避免把初始世界绝对值重复加一遍。
- 观测按它发生时生效的基点版本投影；版本间公共交集身份稳定，对称差属于“有实物但相邻小段间身份不明”（`disputed`）。两个带条即使共用基点、时间相近，也不按时间对齐，只按几何落点判定。

## 可证覆盖的质量门

| quality | 结论 |
| --- | --- |
| `clear` | 连续探测可定位，边界按“基点不确定度 + 台架 boundaryErrorM”双侧侵蚀后可证 |
| `preview` | 只证明有实物（presence），机载预览不给完整覆盖；独立机会取回原始影像后才可证 |
| `oblique` | 树边斜视单方向不可证；同一带条两个校准方向（基点版本）的并线交集侵蚀后可证 |
| `masked` | 植被遮挡，既不可证也不承认可见 |

- 重复扫看见相同的苗：落点与覆盖范围随校准方向变化，几何上做并集/交集，绝不因帧号或时间近而重复计米。垄向掉头后帧号复用，由 `device|boot|position` 幂等去重。
- `cropMark` 是合成检测中心点，只给点证据，不构成连续全覆盖；报文不带 base 时，若该 strip 只有一个已知基点则继承。
- 只有“能定位且没有重复计算”的侵蚀后区间进入 `proven`，再折成 `yieldKgPerM` 的公斤范围。

## 两种返航窗口做法

窗口 `usable=24`，两种任务共享同一观察设备和电池返航，互斥：

- **方案一 ridge（21）**：把存在争议的整条垄补测成同一基准，地面认证把两组基准并线（`mergeProofs` 留两组版本证明），历史身份对称差全部解除，再由新基准 clear 侵蚀出可证。
- **方案二 raw（14）**：追回一条边界独立的原始影像，把该 preview 带条直接签出，争议小段继续留在待查。

先做哪一片会改变下一张订单实际能领到的范围：raw 后只剩 10，本架次无法再做 ridge；ridge 后只剩 3，无法再取原图。另一支队伍已有可靠边界的田块，只按世界范围是否相交判断相关性，无关测线挡不住它的订单。

## 派工与已采扣减

- 签出只从当前 `proven` 且未被其他订单占用、未被预留/已采扣减的世界范围切；待查段（preview/oblique/masked/disputed/unlocated）一律签不出去。
- 地面终端 `harvest` 的 `worldRange` 是工单世界坐标，进入只追加的永久台账。任何后续换基、重算覆盖都不会让它回到可发。
- 已领垄段保存 `originalRange`，复核始终按原范围报告当前覆盖、已采扣减、争议与不能归属部分；换基只改变覆盖解释，不改变已采世界扣减。
- 重复采收回报在手机本地和服务端台账两层幂等，服务端识别后写入修订流，不二次扣减。

## 修订流

`service.syncFeed(afterSeq)` 按游标返回：`revision`（迟来基点修订）、`duplicate`（网关层与派工层重复回报）、`capacity`（新可证覆盖形成的可用容量）、`gap`（设备保留窗口外缺口）。手机端重连后据此发现全部变化。

## HTTP 路由

```
GET  /state /presale /plots /strips /feed?afterSeq= /missions/options /missions
POST /missions                         安排并完成一条测线 {type,stripKey}
POST /orders                           建订单
POST /orders/:id/allocate              签出可派小段
GET  /orders/:id                       同一订单各段覆盖/扣减/不能归属
POST /claims/:id/complete              采收回报（世界范围）
GET  /claims/:id/verify                按原范围复核
POST /phones/:crew/offline|report|sync 手机离线包、本地记录、重连同步
GET  /phones/:crew/local               断线自查采了多少
POST /sim/advance /sim/inject          推场景时钟、注入现场来件
POST /sim/:device/isolate|restart|drop-reply|reconnect
```
