# Wave 1 验证与改动清单

完成范围：权限模式、外部权限与下载开关、唯一 AI 协调员、附件与提取/OCR、聊天搜索、管家闭环工具、引用与选择题、活动状态和单回复持久化。完整接口请求/响应见 [wave1-backend-contracts.md](wave1-backend-contracts.md)。

## 测试输出

`npm test`（完整仓库套件）：

```text
tests 217
suites 0
pass 217
fail 0
cancelled 0
skipped 0
todo 0
duration_ms 9815.66925
```

随后最终消息默认字段与 preload 构建修复的定向复验：

```sh
node --test tests/ux-wave1-backend.test.mjs tests/m1-electron-ipc.test.mjs
```

```text
tests 21
pass 21
fail 0
cancelled 0
skipped 0
todo 0
duration_ms 6161.28275
```

```text
npm run check:imports
Import check passed: 128 source files
Runtime-only imports (3): existing embedding-local/class-a-migration/project-refinement-render dynamic imports

npm run build:renderer
vite v6.4.6 building for production...
55 modules transformed.
built in 766ms

Packaged preload smoke passed: webUtils drag path and chat:search allowlist

git diff --check
(no output; exit 0)
```

打包过程中发现并修复 `Unexpected preload imports`：vite.config.mjs 的 ESM → sandboxed CJS 生成器需要同步新增 `webUtils`。未手改 dist 文件。生成后的真实 dist/preload.cjs 已在 VM 中验证路径 helper 和新 IPC allowlist。

独立复审：45/45 pass，0 fail/skip；另外独立验证 kickoff 不重复、伪造 trigger ID 被拒、镜像房间预览成功。初审发现和复验结果分别保留于 [wave1-review-r1.md](wave1-review-r1.md)、[wave1-review-r2.md](wave1-review-r2.md)。

## 验证边界

- Office 附件测试实际生成并解析 DOCX/XLSX/PDF；新增 fixture 只注入 RSS 采样。完整套件中的生产 RSS 采样测试也通过，本次没有 `/bin/ps` EPERM 导致的跳过。
- OCR 的字节传递、平台条件、6 秒强杀、失败空字符串和搜索接入已有单元覆盖。真实 Swift smoke 在本沙箱无法写默认 Clang ModuleCache，6 秒内 SIGKILL 并正常返回空文本；本轮未证明实际 Vision 中文/英文识别质量，需宿主复验。没有绕过沙箱或修改用户缓存目录。
- 附件、迁移和权限测试使用新建的隔离临时 dataDir；未读取或修改既有演示数据目录。临时日志、OCR 图片和中断测试遗留目录已清理。
- 伙伴私聊沿用项目现有 local_preview 传输状态，未声称实现新的真实外部联邦传输。
- Wave 2 新界面未实现；唯一 Workbench 修改是下载开关从项目级状态读取，且无外部成员时可设置。

## 精确新增／修改文件

- `apps/desktop/Workbench.jsx`
- `docs/wave1-backend-contracts.md`
- `docs/wave1-review-r1.md`
- `docs/wave1-review-r2.md`
- `docs/wave1-validation.md`
- `electron/desktop-service.mjs`
- `electron/ipc-router.mjs`
- `electron/main.mjs`
- `electron/preload.mjs`
- `packages/runtime/agent-engine.mjs`
- `packages/runtime/approval-gateway.mjs`
- `packages/runtime/chat-attachments.mjs`
- `packages/runtime/chat-interactions.mjs`
- `packages/runtime/chat-search.mjs`
- `packages/runtime/file-commit-gateway.mjs`
- `packages/runtime/file-io-worker.mjs`
- `packages/runtime/index.mjs`
- `packages/runtime/permission-policy.mjs`
- `packages/runtime/setup-tools.mjs`
- `packages/runtime/shared.mjs`
- `packages/runtime/vision-ocr.mjs`
- `packages/runtime/vision-ocr.swift`
- `packages/runtime/workspace-store.mjs`
- `skills/crewlink-setup/SKILL.md`
- `tests/desktop-batch2.test.mjs`
- `tests/m1-electron-ipc.test.mjs`
- `tests/m1-runtime-security.test.mjs`
- `tests/skill-registry.test.mjs`
- `tests/ux-wave1-backend.test.mjs`
- `vite.config.mjs`
