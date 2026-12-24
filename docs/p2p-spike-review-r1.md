结论：通过

本结论限于本轮可检查的实现、离线协议测试和启动失败清理；不代表公网、跨网 NAT 或实际数据中继验收通过。审查者未编写被审实现，采用独立代理审查，未进行跨模型验证。

## 范围与证据

- 对照本轮原始需求，读取 `packages/p2p/spike-transport.mjs`、`tools/p2p-spike.mjs`、`tests/m0-p2p-spike.test.mjs`、`docs/P2P-SPIKE.md`，以及 actor 身份契约和锁定安装版本的 Hyperswarm / HyperDHT / dht-rpc 源码。
- `node --test tests/m0-p2p-spike.test.mjs`：最终复核 15 tests，15 pass，0 fail，0 skipped。包含双向消息、错误口令、伪造 Host 指纹、签名篡改、Noise 会话绑定差异、提前应用消息、超长帧、身份恢复重连、子进程自然退出、中继路径分类、强制路径变化拒绝及跨连接 proof 重放拒绝。
- 独立内存桩检查：在同一状态机完成握手并成功 ping 后，将观测路径从 `relay` 改为 `direct`，强制中继端下一次 ping 拒绝 `p2p/relay-path-lost`，两端 close 完成；未实际建立中继。
- 独立路径分类桩检查：非强制端 rawStream 地址匹配已观察的中继地址时返回 `relay`，不同地址返回 `direct`。同时核对本地 HyperDHT 的 client/server 中继均使用不带 options 的 `dht.connect(publicKey)`，而 Hyperswarm 对端连接带 options。
- `P2P_TIMEOUT_MS=500 node tools/p2p-spike.mjs self-test`：退出码 1，依次记录 `p2p/discovery-failed: EPERM`、`p2p/startup-cleanup-recovered: EPERM`、`acceptance/failed: EPERM`；本次运行自然退出，未出现未处理异常或 `p2p/cleanup-timeout`。

## 阻断项

无未解决 B1。

审查过程中发现的两项路径问题已在实际文件中修正并复核：默认端未记录对端要求的中继；强制中继只在握手结束时检查，未限制后续路径升级。现实现持续记录内部中继连接，并在 send / ping / 接收应用帧时检查强制路径。

认证协议将角色、topic、双方规范化公钥及指纹、双方随机挑战和 Noise handshakeHash 共同签入 transcript，并验证 HMAC 与 Ed25519 签名；未发现可绕过 Host 指纹或邀请口令验证的路径。loopback 明确报告未加密模拟，未冒充 Noise 或公网证据。

## 建议项

S1｜依赖升级时保留中继识别及启动失败清理的针对性回归｜当前中继识别依赖 `dht.connect` 参数形态，启动失败清理依赖 `dht.io` / UDX 内部资源；这些判断已核对当前安装源码，不能自动推定对未来版本成立。

## 未验证与限制

- 当前环境拒绝 UDP bind，未运行成功的真实 Hyperswarm 建联，未获取真实 RTT、Noise 流传输或实际中继证据。
- 未提供两台跨网设备和 blind-relay 服务，因此跨网、实际 relay、真实 DHT 成功建联后的全部句柄释放仍需按文档模板实测。
- forceRelay 的保证是接受与使用应用连接时必须观测到中继；底层仍可能先直连或随后升级，适配器会拒绝。未证明所有网络条件下均能建立中继。
- 内存桩覆盖协议和路径分支，不替代真实网络。未修改被审实现，未保留临时复现文件。
