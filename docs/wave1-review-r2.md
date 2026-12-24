结论：通过

独立复审当前最终代码；首轮记录保留在 `docs/wave1-review-r1.md`。本轮没有剩余 B1 阻断，也没有新增 S1 建议。

## 首轮问题复验

- B1 旧默认员工工具迁移：`WorkspaceStore.initialize` 对完整旧默认工具集合追加 `write_project_file`，明确的 `tools: []` 和受限集合保留。真实旧数据库重开测试通过。
- B1 伙伴私聊镜像附件：附件表使用 `(id, room_id)` 主键，桌面 facade 只对实际镜像目标调用 `shareToRoom`；读取与预览继续同时检查 room ID 与 attachment ID。两房间预览/搜索和无关房间拒绝测试通过。独立最小复现原 `attachment/not-found` 路径现已成功。
- S1 OCR 路径重开：`ChatAttachments.stage` 把安全读取的 `source.data` 交给 helper，经 stdin 送至 Swift；Swift 使用 `CGImageSourceCreateWithData` 与 `VNImageRequestHandler(data:)`，不再解析附件路径。6 秒截止、输出上限、像素上限与失败返回空字符串保留。
- S1 kickoff 重复：内部 callback 复用已落库 kickoff 的 messageId。独立实跑核对群内相同 kickoff 文本恰好一条、role 为 assistant；普通 `startRun` 伪造复用该 messageId 仍返回 `message/trigger-conflict`。
- runtime 构造遗漏：engine 现收到同一实例的 attachments / interactions；真实 facade 附件、choice 与取消测试通过。

## 独立测试输出

命令：

```sh
node --test tests/ux-wave1-backend.test.mjs tests/m1-runtime-security.test.mjs tests/m1-electron-ipc.test.mjs tests/skill-registry.test.mjs
```

结果：`tests 45; pass 45; fail 0; cancelled 0; skipped 0; todo 0`，退出码 0。覆盖三档权限、外部 Fail-Closed、来源受众与撤权、IPC 伪造身份拒绝、密钥隐藏、单回复持久化、附件提取搜索、replyTo、choice 中止、管家工具与伙伴私聊镜像。

独立最小场景输出：`PASS kickoff count=1; forged kickoff reuse rejected; peer DM mirror preview succeeds`，退出码 0。

`npm run check:imports`：`Import check passed: 128 source files`，退出码 0；保留三条既有 runtime-only 动态导入提示。

## 未查部分与限制

本次仅修改审查文档，未修改生产代码或测试，未访问既有演示数据目录；独立测试目录建于系统临时目录下，已清理。Office 提取测试使用真实解析子进程，RSS 采样由测试 fixture 注入。没有把上述 45 项声称为全仓套件结果；全套宿主测试由主执行者/协调者负责。未实测真实 macOS Vision 的识别质量或冷启动成功率，OCR 保留明确的 unavailable 降级。Wave 2 渲染器交互与真实联邦传输不在本轮验收范围。
