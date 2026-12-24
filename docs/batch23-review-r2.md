结论：打回

独立复核当前工作树。R1 的两个复现路径已修复；本轮发现一次授权仍可被另一员工抢先消费，需进一步收紧授权匹配。未修改实现。

## 阻断项

### B1-3｜批准员工 A 的一次授权仍可被员工 B 消费

证据位置：`packages/runtime/approval-gateway.mjs` 的 `consume()`，匹配条件仅含 project/requester/operation/resource，没有检查 grant.employeeId 与 input.employeeId。`file-commit-gateway.mjs` 确实传入 options.employeeId；`agent-engine.mjs` 的工具执行 actor 为原始请求者，因此 owner 启动的不同员工任务共享 requesterPrincipalId。

独立复现使用真实 `ApprovalGateway` 和真实 `ProjectFileAuthSerializer`，SQLite 为内存，不写外部目录：

```js
const owner = { kind: 'local-owner', callerId: 'owner' };
const gateway = new ApprovalGateway();
const base = { projectId: 'p', operation: 'sensitive_read', resource: 'read.txt' };
const card = gateway.requestApproval({ ...base, employeeId: 'A' }, owner);
const waiting = gateway.waitForDecision(card.id).then(() =>
  gateway.serializer.run('p', () => {
    try { return gateway.consume({ ...base, employeeId: 'A' }, owner); }
    catch (e) { return { code: e.code }; }
  }));
const decision = gateway.decideApproval(card.id, owner, 'approve_once');
const other = gateway.serializer.run('p', () =>
  gateway.consume({ ...base, employeeId: 'B' }, owner));
const [, b, a] = await Promise.all([decision, other, waiting]);
```

实测结果：

```json
{"approvedEmployee":"A","consumedBy":"B","grantEmployee":"A","approvedWaiterResult":{"code":"approval/required"},"pending":["A"]}
```

这是实际队列顺序：授权事务完成后、A 的 waiter 重试入队前，已排队的 B 操作会先执行。批准 A 的卡片却执行 B 的请求，A 再次被询问；R1 新增的 retry loop 避免了无卡 pending，但不能纠正授权对象错误。

影响：用户基于卡片所显示的源员工批准一次操作，授权被同 requester 下其他员工使用。违反第 5 项源员工续跑的对应关系，也使 strict_audit 的员工级一次批准失去意义。建议至少对 `approve_once` 匹配 employeeId；更精确时绑定 run/call。没有 employeeId 的旧式 owner/direct-file 授权需明确兼容规则，不能默默成为任意员工通配符。`approve_project` 可继续遵循现有明确的项目级语义。

## 已关闭的 R1 问题

- B1-1：独立重跑原跨 endpoint 凭据路径。相同规范化 endpoint 继续使用已保存 key；新远程 endpoint 无 key 时停止请求；切到 loopback 的测试与拉取均无 Authorization；保存 endpoint 变化后旧 key 已删除。当前前端同时清空跨 endpoint 的未保存 key。
- B1-2：实跑本仓并发回归，原共用卡批准一次后，第二个 run 得到新的可操作卡；再次批准后两 run 均 committed，pending 为 0。单 run approve_once、approve_project 和取消等待的回归均通过。
- S1 灰文：DefaultModel 中残留文案已移除。
- S1 veil：无效 `.chat-pane` 选择器已移除；`.messages.is-obscured` 的 blur(3.5px)+opacity:.65 只作用消息容器。此为代码检查，未宣称最终视觉已经实测验收。

## 本轮实跑

```text
TMPDIR="$PWD" node --test --test-name-pattern='resumes the exact|cancelling while awaiting|concurrent runs sharing' tests/m1-runtime-security.test.mjs
4 pass / 0 fail

TMPDIR="$PWD" node --test tests/batch23-provider-credentials.test.mjs tests/settings-render.test.mjs
8 pass / 0 fail
```

此外独立内存 provider 攻击复现通过修复断言；上述跨员工 grant 队列复现仍失败。测试临时目录均在仓库，审查临时目录已清理。

## 需求覆盖与验证边界

当前能确认的剩余功能阻断是 B1-3；没有根据缺少截图直接判定其他 UI 实现失败。公共 dropdown 使用原生 top layer 并保持 modal DOM 归属，模型弹层与模型列表有高度限制，引用、clipboard allowlist、媒体空查询路径已有相应代码与逻辑测试。

但 brief 要求“每个 modal/dropdown”的真实滚动、选择、碰撞位置与底部按钮可达性，本轮仍未进行浏览器/Electron 全量操作；真实剪贴板读回、暗色头像、多视口视觉验收也没有由本审查者实测。它们属于尚未完成的环境验证，不应写成已确认功能缺陷，也不能以 SSR/source assertion 替代通过。最终交付应分别说明代码修复、实际跑通的门禁和这些待验证范围。
