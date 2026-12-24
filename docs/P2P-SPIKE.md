# M0-C P2P Spike

## 版本与协议边界

固定 `hyperswarm@4.17.2`，与本项目已安装版本、`package.json` 精确版本及 `package-lock.json` 保持一致，便于两台设备复现同一传输实现。该版提供 Noise 加密双工流、topic 发现、连接重试及 `destroy()`。不据此声称它是最新版本。升级时需重新验证握手、断线恢复和路径探测。

一手依据：[Hyperswarm](https://github.com/holepunchto/hyperswarm)、[HyperDHT](https://github.com/holepunchto/hyperdht)。具体行为以锁文件对应的本地 `hyperswarm/index.js`、`hyperdht/lib/connect.js`、`hyperdht/lib/server.js` 为准。

应用身份由 `packages/core/contracts/actor.mjs#createNodeIdentity` 生成：Ed25519 SPKI DER 的 SHA-256 指纹。调用方提供 `{ algorithm, nodeId, publicKey, privateKey }`，前三项遵循现有契约，`privateKey` 是仅供可信进程签名的 Node KeyObject 或 PEM；不会发给对端。`generateNodeIdentity()` 可生成临时测试身份。

每个连接交换角色、topic、公钥、指纹和 32 字节随机挑战；双方将这些字段与当前 Noise `handshakeHash` 组成规范化 transcript。双方分别计算角色隔离的 HMAC-SHA256，并用 Ed25519 签署 transcript 与 HMAC；验证公钥指纹、HMAC、签名之后交换 ready，才开放应用消息。Peer 额外核对邀请命令的 `expectedHostNodeId`。错误密钥、假指纹、会话转发、非法顺序、超长帧和握手超时均断开并记录 `auth/handshake-failed`，不记录私钥、口令或完整证明。

Host 验证的是持有邀请码且证明对应私钥的节点。当前接口没有指定受邀 Peer 指纹的参数，不能区分多个都持有邀请码的合法密钥持有人。CLI 每次 host 运行生成新的随机邀请码；本次运行内允许复用以支持重连，并非消费一次即失效的邀请管理服务。停止 host 后邀请失效。CLI 重连复用应用层身份，但重新生成 Noise 连接及挑战。

## API

```js
import { createHost, joinPeer, generateNodeIdentity, createLoopbackNetwork } from '../packages/p2p/spike-transport.mjs';

const hostIdentity = generateNodeIdentity();
const shared = { topicHex, inviteSecret }; // 均为 64 位小写 hex（32 字节）
const host = createHost({ ...shared, nodeIdentity: hostIdentity });
await host.ready;
const peer = joinPeer({ ...shared, nodeIdentity: generateNodeIdentity(), expectedHostNodeId: hostIdentity.nodeId });
const session = await peer.waitForConnection({ timeoutMs: 45000 });
session.on('message', data => console.log(data));
session.send({ text: 'hello' });
console.log(await session.ping()); // { rttMs, connectionInfo }
await peer.close();
await host.close();
```

`createHost` / `joinPeer` 同步返回端点；`ready` 等待启动，Host 还等待 DHT announce。`on('connection', session)` 仅在认证后触发。`waitForConnection()` 有超时，认证失败立即拒绝。`session.close()` 关闭单个连接；`endpoint.close()` 幂等、取消等待者及心跳请求、销毁全部连接并等待 `swarm.destroy({ force: true })` 完成，避免退出时继续等待 DHT unannounce。调用方的周期定时器由调用方清理。

可传 `bootstrap: ['127.0.0.1:49737']` 或 HyperDHT 接受的节点数组使用私有 DHT。需事先运行持久 bootstrap 节点。纯离线测试用两端共享的 `loopback: createLoopbackNetwork()`：不创建 UDP/DHT，执行同一个认证和消息状态机，会话绑定使用随机模拟值，明确报告 `transport: memory-simulation`、`encrypted: false`、`path: loopback`。这只验证应用层协议，不能作为 Noise、NAT 或公网成功证据。

## 中继与路径证据

`forceRelay: true` 需要 `relayPublicKey`；CLI 从 `P2P_RELAY_PUBLIC_KEY` 读取 64 位小写 hex 的 blind-relay 服务公钥。公共 DHT bootstrap 节点用于发现，不自动提供数据中继。本 Spike 不假设任何免费公共中继，也不自动部署第三台设备。

适配器通过该版本 `relayThrough` 回调请求中继，跟踪到中继的实际连接，并把应用 UDX 的远端地址与中继连接远端地址比较。强制模式只有匹配时才允许认证成功，后续发送、接收和 ping 也持续检查；不能观测中继或升级为直连时拒绝，绝不把传入标志当成中继成功。此版本仍可能抢先建成直连，强制模式会拒绝这种连接，不能保证每种网络上中继都可建立。实际中继服务和跨网路径尚待验收。

`connectionInfo` 包括 `transport`、`encrypted`、`path`、`forceRelayRequested`、`remoteAddress` 和 `evidence`。路径是测量当时的观测，可随底层升级变化；`unknown` 不能当作直连或中继通过。DHT `peerInfo.relayAddresses` 属于发现路由，不作为数据中继证据。

## 实测命令

同一版本 Node.js（项目要求 >=24）及锁文件依赖下运行：

```sh
node --test tests/m0-p2p-spike.test.mjs
node scripts/check-imports.mjs
node tools/p2p-spike.mjs self-test
```

`self-test` 在同机启动两端，使用真实公共 Hyperswarm DHT，等待 Host announce，再进行握手和 3 次 ping，输出路径及平均 RTT；默认建联限时 45 秒，总 watchdog 65 秒，超时清理，额外 5 秒清理仍未结束则记录失败并退出。可用 `P2P_TIMEOUT_MS=60000` 调整建联等待。它不能替代两个网络间的 NAT 穿透测试。

两台设备分别连接不同网络（例如家庭宽带与手机热点）：

```sh
# 设备 A
node tools/p2p-spike.mjs host
# 设备 B：复制 A 打印的完整一行命令
node tools/p2p-spike.mjs join <topicHex> <hostNodeId> <inviteSecret>
```

Host 持续接受连接，每 10 秒测心跳，Ctrl-C 清理退出。Join 发 3 次 ping，销毁自身端点，使用同一 Ed25519 身份重建端点，再发 3 次 ping；完成输出 `acceptance/passed`、`reconnects: 1`。这验证应用身份在新连接上恢复，不验证进程重启后身份持久化，也不代表 Hyperswarm 内部重试耗时已被测量。

有可用 blind-relay 服务时，两端设置相同公钥：

```sh
P2P_RELAY_PUBLIC_KEY=<relayNoisePublicKeyHex> node tools/p2p-spike.mjs host --force-relay
# Host 输出的加入命令已带环境变量与 --force-relay
```

邀请命令含临时口令，只发给第二台测试设备；验收记录脱敏该行。其余结构化日志可直接收集。

## 本次执行记录（2026-12-08）

- `node --test tests/m0-p2p-spike.test.mjs && node scripts/check-imports.mjs`：退出码 0；15 个测试通过，0 失败、0 跳过；65 个源文件的静态导入检查通过。另有 2 个既有非字面量动态导入，仅报告为运行时解析项（`packages/memory/embedding-local.js`、`tests/m0-class-a-migration.test.mjs`）。
- `self-test`：已尝试，当前执行沙箱禁止 UDP bind，`p2p/discovery-failed` / `acceptance/failed` 为 `EPERM`。未完成公网建联，无公网 RTT 或直连/中继成功结论。锁定依赖的启动失败清理会重抛 bind 错误，适配器在这一分支关闭所跟踪的 native sockets 与网络接口 watcher，输出 `p2p/startup-cleanup-recovered`；最后一次探针自然退出码 1，未触发清理超时。
- 两台跨网真机与实际数据中继：未执行，待有对应设备和中继服务后按下表验收。
- 纯离线资源释放测试通过不等于真实 DHT 句柄释放已完成实测。

## M0 验收记录模板

| 项目 | 填写内容 |
| --- | --- |
| 日期 / 操作人 / commit 或文件快照 | |
| 两端 Node / OS / hyperswarm / 锁文件哈希 | |
| 网络 A / B、是否跨网 | |
| 模式：self-test / 跨网 / force-relay | |
| bootstrap：公共 / 私有；中继服务版本 | |
| Host / Peer 应用指纹（不填私钥和邀请码） | |
| 双向 handshake-ok / 失败原因 | |
| 首次 3 个 RTT（ms）及路径原始字段 | |
| 重连次数、重连 3 个 RTT、身份一致性 | |
| forceRelayRequested / path / evidence | |
| 断开后 Host 持续监听、下一次握手 | |
| 两端 close 及自然退出、是否 cleanup-timeout | |
| 错口令 / 假 Host 指纹拒绝证据 | |
| 结论：通过 / 失败 / 未覆盖 | |
| 脱敏日志位置、失败诊断、复验条件 | |
