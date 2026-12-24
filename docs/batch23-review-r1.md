结论：打回

独立审查对象：当前工作树 Batch 23 diff，与 `batch23-astra-brief.md` 全文逐项核对。未采用实现者自评作为证据。审查期间工作树仍有其他代理修改；下列行号对应本轮读取版本。

## 阻断项

### B1-1｜切换供应商地址后会向新 endpoint 发送旧供应商密钥

证据位置：`apps/desktop/ModelSettings.jsx:49–61,73`；`packages/runtime/provider-registry.mjs:99–110,148–158`。

`change()` 清空模型但保留账户 ID、已保存密钥标记以及尚未保存的 key。测试连接在新地址下继续携带原账户 ID，后端通过 `apiKey?.trim() || storedKey` 读取旧密钥，未比较规范化后的 endpoint/protocol。保存新地址且留空 API Key 时，UI 不提交 apiKey 字段，后端也不会解绑旧密钥；接下来的拉取和聊天继续使用它。

独立实跑：纯内存 store 与 fake fetch，不访问网络、不读取真实密钥。构建已有 OpenAI 账户，旧地址 `https://old.example/v1`，secret 返回合成值 `SYNTHETIC_OLD_VENDOR_KEY`。执行：

```js
await registry.testConnection({ accountId: 'existing', baseUrl: 'http://localhost:9999/v1', apiKey: '' }, owner);
registry.saveAccount({ id: 'existing', vendor: 'magpie', baseUrl: 'http://localhost:9999/v1', manualModels: [] }, owner);
await registry.discoverAccountModels('existing', owner);
```

两次捕获请求均为新地址 `/models`，均携带 `Authorization: Bearer SYNTHETIC_OLD_VENDOR_KEY`。新地址也可以是另一远程域名，调用链完全相同。

影响：brief 的切换 preset 与 Magpie 无 Key 路径会把用户没有重新提供的旧凭据转发给新接收方。该问题包含既有凭据复用逻辑，但正处于本次明确要求交付的 endpoint 切换与 optional-auth 路径内。

建议：按规范化 endpoint 和 protocol 绑定凭据；测试新 endpoint 时不得回退到旧账户密钥；保存 endpoint 变化且没有明确新 key 时解绑旧凭据。UI 切换 endpoint/preset 同步清空尚未保存的 key。保留同一 endpoint 留空更新的既有语义，并测试两条路径。

### B1-2｜并发 run 共用一次授权卡，第二个 run 产生不可处理的新 pending

证据位置：`packages/runtime/approval-gateway.mjs:25–26,59–60,77–80`；`packages/runtime/agent-engine.mjs:127–147`。

pending 去重仅包含 project/requester/operation/resource/employee，没有 run/call。两个同项目、同员工的并发 run 读取同一文件时共用一个 approval ID。`approve_once` 会唤醒这个 ID 下所有 waiter，但 grant 只有一次；第二次执行再次抛 `approval/required`，在 outer catch 被直接转成工具错误，未再次发出 `approval_required` 事件。

独立实跑：在仓库内临时目录创建真实 runtime/SQLite 与文本文件，设 `strict_audit`；用 Pi `AssistantMessageEventStream` 脚本让两个并发 `startRun({projectId:'p', employeeId:'steward', text:不同文本})` 都调用 `read_project_file('read.txt')`。等两个 approval 事件后仅批准一次，等两 run 完成。实际结果：

```json
{"sameApproval":true,"approvalEvents":2,"toolResults":[{"isError":false},{"isError":true,"text":"approval/required"}],"pending":1}
```

两个 approvalEvents 都发生在批准之前；第二次生成的 pending 没有对应事件，因此前端删除原卡后没有新卡可操作。runtime 允许并发 startRun；ChatPane 运行中仍允许通过 Enter 发送，不只是不可达的底层调用。临时目录已删除。

影响：源任务未能完成被打断的工具操作，又没有可处理的授权入口，不满足 brief 第 5 项的准确自动续跑。一次授权不能为解决此问题而变成无限次授权。

建议：将 pending/一次性 grant 绑定 run/call，或在 retry 再次遇到 approval/required 时重新挂起并发出可见新卡；明确同员工并发的卡片归属。增加两个同源并发 run 的回归，验证每个真实工具执行都有对应授权且不会遗留不可见 pending。

## 建议项

- S1｜`ModelSettings.jsx` 的 DefaultModel 仍输出“按模型实际能力生效”，而 brief 要求移除残留次级灰文；EmployeeForm 中相同文案已移除，建议统一。
- S1｜`styles.css` 新增的 veil 选择器是 `.chat-pane:has(.messages.is-obscured)::after`，当前 ChatPane 根元素为 `.conversation`，未找到 `.chat-pane` 的 JSX 元素。blur 本身生效，但所述半透明 veil 没有命中。建议把 veil 限定在消息区域，不覆盖标题/侧栏。

## 本轮验证与限制

- 实跑 `npm run check:css-tokens`：通过，字体 `[12,13,14,16,20]`，圆角 `[6,8,12,16]`，小于 12px 为 0。
- 实跑 `npm run check:imports`：通过，148 个源文件；3 个既有动态导入提示。
- 实跑 `node --test tests/batch23-controls.test.mjs tests/batch23-usage.test.mjs tests/clipboard.test.mjs tests/chat-search.test.mjs tests/wave2-chat-flow.test.mjs`：19/19 通过。
- 已静态核查 clipboard frontend/native fallback、IPC schema 的 UTF-8 1MB 双重限制、preload allowlist、loopback URL 判定、空 key stream 的 header 删除、群聊引用/私聊引用、Native Popover 的 modal DOM 归属及 viewport clamp。
- 未修改实现，未运行真实外部 provider 请求，未读真实密钥，未碰既有演示数据目录或参考项目。
- 本审查没有完成 Electron 实际剪贴板读回、实际浏览器全量 modal/dropdown 的几何与键盘验证、真实暗色/窄屏视觉验收；SSR 和源码断言不构成这些 UI 项的实测通过。renderer build 与全量测试由负责人汇总，未在本轮重复构建。

修复阻断项后须独立复核，不应将本轮 19 项测试通过解释为整体交付通过。
