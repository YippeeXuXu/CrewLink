结论：打回

审查范围：完整 Wave 1 brief、当前 git diff、新增 runtime 模块及真实桌面 facade。独立只读审查；未编辑生产代码或测试，未访问既有演示数据目录。

## 阻断项

B1｜旧默认员工没有获得普通项目写工具｜`packages/runtime/workspace-store.mjs:93-95`、`packages/runtime/agent-engine.mjs` 的 `#authorizeTool`、`packages/runtime/shared.mjs`｜旧数据库员工保留三项默认 tools，新版本只在创建员工时使用新增的 `write_project_file`；旧员工在默认 `auto_collaborate` 模式仍会被 `auth/tool-denied` 拒绝普通项目文件写入。IPC 员工编辑也没有 tools 字段，无法通过前端补齐。｜仅迁移完整旧默认工具集合；保留明确受限工具集合与 `tools: []`，并增加旧数据库重开验证。

独立最小复现（仓库根目录执行；测试目录最后删除）：

```sh
node --input-type=module <<'JS'
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { WorkspaceStore } from './packages/runtime/workspace-store.mjs';
import { tmpdir } from 'node:os';
const d = mkdtempSync(join(tmpdir(), 'crewlink-review-migration-'));
const actor = { kind: 'local-owner', callerId: 'owner' };
let store = new WorkspaceStore(join(d, 'workspace.sqlite'));
try {
  store.initialize(actor);
  store.updateEmployee('steward', { tools: ['list_project_files', 'read_project_file', 'create_deliverable'] }, actor);
  store.close();
  store = new WorkspaceStore(join(d, 'workspace.sqlite'));
  store.initialize(actor);
  console.log(JSON.stringify({ permissionMode: store.getCompany().permissionMode, tools: store.getEmployee('steward').tools }));
} finally { store.close(); rmSync(d, { recursive: true, force: true }); }
JS
```

实际输出：`{"permissionMode":"auto_collaborate","tools":["list_project_files","read_project_file","create_deliverable"]}`。预期完整旧默认集合包含新写工具，明确受限集合维持原样。

B1｜伙伴私聊镜像附件无法预览｜原 `sendPeerMessage` 镜像直接复用 attachment ID；附件表按来源 room 绑定，`attachment:readPreview` 按目标 room 查找｜真实 facade 创建 peer_dm 邀请、加入、发送图片后，接收房间预览稳定返回 `attachment/not-found`，违反私聊附件可用性要求｜增加目标房间的受控附件绑定，保持 room ACL。主执行者已修复，独立复验待完成。

复现输出（房间标识已替换）：目标 `roomId=room-b`、附件来源 `roomId=room-a`；`attachment:readPreview({ roomId: mirroredMessage.roomId, attachmentId: mirroredMessage.attachments[0].id })` → `attachment/not-found`。

## 建议项

S1｜OCR 接收安全读取后的图像 bytes，避免重新解析路径｜Office/text 提取使用已校验的 `source.data`；OCR 当前把存储绝对路径交给 Swift，后者通过 URL 重新读取。此路径没有 pinned-cwd 与内容哈希保护。建议使用 stdin + `CGImageSourceCreateWithData` / `VNImageRequestHandler(data:)`。此次未实跑真实 Vision 的并发替换攻击，不作为已验证漏洞。

S1｜管家 mention 使用已持久化的 kickoff 消息作为触发源｜原 callback 再用同文启动 owner run，造成一条管家安排后又持久化一条同文用户消息。主执行者正在改为校验并复用内部 kickoff 来源，独立复验待完成。

## 已检查与证据

- 外部 actor 不享受 owner 自动审批；`view_only` / `chat_only` 禁止调用员工，显式外部权限检查保留。
- 附件原始路径与存储写入复用无 symlink 的 worker；跨房间附件 ID 被拒绝。
- replyTo 从实际消息重建姓名和摘要，检查房间、受众与可见范围。
- choice 的回答校验、取消、超时与 pending 清理具备实测覆盖。
- 多工具单次回复持久化、附件提取搜索、管家配置工具由真实 facade 测试覆盖。
- 初次审查发现 `createCrewLinkRuntime` 未把 attachments/interactions 传入 engine，主执行者已修复该构造遗漏。
- 独立执行 `node --test tests/ux-wave1-backend.test.mjs`：9 tests，8 pass，1 fail。唯一失败为 `typing` phase，测试 fixture 当时未发送 SDK `start`；主执行者已修 fixture，待重跑。

## 限制

本轮实现和测试仍由主执行者同步修改；以上结论对应发现时实际代码。未完成全套测试、真实 macOS Vision 中文识别质量验收或 Electron 渲染器操作验收；Wave 2 UI 不在本审查范围。独立复现的临时目录已清理。
