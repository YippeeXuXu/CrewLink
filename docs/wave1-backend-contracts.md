# CrewLink 运行时与 IPC 契约

> 本文沿用 Wave 1 交接结构，列出后续变更。U-135 将本方员工权限拆为沙箱和审批方式。旧值只在迁移和兼容时转换，项目上限只能收紧。外部联结仍须显式授权。当前契约见 [权限策略](../packages/runtime/permission-policy.mjs)、[主进程路由](../electron/ipc-router.mjs) 和 [预加载白名单](../electron/preload.mjs)，早期构建见[预览版记录](./M4-PREVIEW-VALIDATION.md)，本轮已验范围见[本批复测](./ISSUE-TRACKER.md#office-results)。

所有调用使用 `window.crewlink.invoke(method, payload)`（现有 `apps/desktop/api.js` 的 `invoke` 直接透传）。底层 Electron channel 为 `crewlink:${method}`。事件继续使用 `window.crewlink.onEvent(callback)` / `subscribe(callback)`；没有新增独立的 `chat:stream` channel。不向 renderer 暴露 actor、文件系统路径、密钥或 runtime 实例。

## [办公升级](./OFFICE-UPGRADE.md)的接口变化

从 `8f4ccb2` 起，方案 A 已接入开发版。下表列出现行入口，验收要求和未验项按 U-137 至 U-147 分项追踪。

| 范围 | 现行接口与行为 |
| --- | --- |
| U-137 总览 | 已移除 `work:*`、`track_work`、`crewlink_manage_work` 和总览专用数据。启动时清理当前空间的旧库，[新备份](../packages/runtime/profile-snapshot.mjs)不导出旧卡，恢复旧备份时忽略 `work`。复盘和手机日报从可见消息和文件回执取数，定时任务沿用调度与接力记录。 |
| U-138、U-139、U-144 群协作 | [委派工具](../packages/runtime/delegation.mjs)由运行时提供。用户点名保留，员工正文提及不启动同事。`delegate_work` 派给指定员工，送审用 `kind: 'review'`，复核人保留原稿，可按自身权限另写报告。`ask_back`、`answer_work` 沿同一委派核实，`cancel_work` 取消指定委派及依赖步骤。结果回原派出方，新稿可再次送审。保留原授权、项目上限、接手人权限和外部来源。建群无需群模型。 |
| U-140、U-143 待发与草稿 | [待发路由](../electron/outbox-routes.mjs)按公司和会话保存草稿、收件人、引用、附件、看图服务绑定及暂停状态。对当前工作直接补图走 `chat:steer`，传本会话已暂存的图片编号、会话、服务绑定和消息标识。仅主动引导进入当前工作，暂停的待发保持原样。`draft:save`、`draft:read` 管草稿。`outbox:save`、`outbox:list`、`outbox:change`、`outbox:remove`、`outbox:send` 管待发。`outbox:steer({id,runId})` 只引导可接收的单人消息，绑定修订版的条目保留待发。按原消息标识核对回执，结果未知标为 `checking`。`outbox:pause({roomId,paused,targets?})` 持久化暂停或恢复，重启不自动解除。 |
| U-141、U-146 提问 | `interaction:respond` 提交手选和自填，允许自填时补充条件随 `customText` 提交。推荐只填未答题。已答题用 `chat:trace({roomId,messageId,section:'choices'})` 从原消息回看。审批、记忆建议独立处理。 |
| U-142 文件 | [文件路由](../electron/delivery-routes.mjs)按来源、权限和版本解析，移除 `delivery:open`、`delivery:return` 及预览、批注编辑、版本对照接口。`delivery:resolve` 返回版本信息。`deliverables:openWith` 省略 `appPath` 时用系统默认应用，另有 `deliverables:listOpenWithApps`、`deliverables:reveal` 和 `delivery:save`。附件与历史版可用获权副本，无法核验的旧记录不按同名文件打开。引用修订保留版本与适用的未解决批注。 |
| U-145、U-147 用量与性能 | [用量汇总](../packages/runtime/usage-ledger.mjs)按所属员工、实际模型分别归集同一批请求，含主模型、副手、整理与重试。缓存只计一次，`missingCount` 含缺少分项的请求，`unreportedCount` 计全部未返回的请求，真实零值保留。沿用 U-136 和聊天分页。 |

## 公共类型

```ts
type EmployeePolicy = {
  sandbox: 'read_only' | 'workspace_write' | 'danger_full_access';
  approval: 'on_request' | 'never';
  reviewer: 'user' | 'auto_review';
};
type SandboxLimit = 'inherit' | 'read_only' | 'workspace_write';
type CoordinationMode = 'direct' | 'coordinator_summary' | 'off';
type AccessLevel = 'read_only' | 'participate' | 'coordinate';
type FileGrant = 'chat_only' | 'read_only' | 'read_and_deliver';
type MemberRole = 'coordinator' | 'executor' | 'member'; // member 保留兼容
// 三种会话定位方式互斥。缺省为管家私聊。
type Conversation = { employeeId?: string; kind?: 'employee_dm' }
  | { projectId: string; employeeId?: string; kind?: 'project_group' }
  | { roomId: string; kind?: 'peer_dm' } // dmRoomId 是兼容别名
// 私聊实际 roomId 为 private:local-owner:owner:<employeeId>；项目 roomId = projectId。
type AttachmentInput = { id: string } | { path: string; name?: string; mime?: string; size?: number };
type Attachment = {
  id: string; roomId: string; name: string; kind: 'file' | 'image'; mime: string;
  size: number; sha256: string; text: string; ocrText: string;
  extractionStatus: 'pending' | 'ready' | 'truncated' | 'unavailable' | 'unsupported';
};
type ReplyTo = { messageId: string; senderName: string; excerpt: string };
type Message = {
  messageId: string; roomId: string; seq: number; createdAt: number;
  role: 'user' | 'assistant'; text: string; thinking: string; toolCalls: object[];
  authorPrincipalId: string; authorLabel: string; attachments: Attachment[];
  replyTo: ReplyTo | null; runId: string | null;
  process: { callId: string; toolName: string; result: object; isError: boolean }[];
  visibilityScope: 'room_public' | 'file_read_required' | 'owner_only';
  audience: string[]; fileIds: string[];
};
type Company = { id: 'company'; name: string; description: string };
// Project 保留现有字段，并增加以下字段；grants 按 principalId 索引。
type ProjectPolicy = {
  sandboxLimit: SandboxLimit; allowAutoReview: boolean; allowExternalDownload: boolean;
  coordinationMode: CoordinationMode;
  goal: string; description: string;
  members: { principalId: string; role: MemberRole }[];
  grants: Record<string, { accessLevel: AccessLevel; fileGrant: FileGrant; allowExternalDownload: boolean }>;
};
```

## 新增／更新方法

| 方法 | 请求 | 返回 |
| --- | --- | --- |
| `company:read`（新增） | `{}` | `Company` |
| `company:update`（新增） | `{ patch: { name?, description? } }` | 更新后的 `Company` |
| `project:read`（新增） | `{ projectId }` | 完整 `Project`（包括 `ProjectPolicy`） |
| `project:create`（扩展） | `{name, memberIds?, workspaceDir?, localDir?, sandboxLimit?, allowAutoReview?, allowExternalDownload?, goal?, description?, coordinationMode?, includeSteward?}` | 完整 `Project` |
| `project:update`（扩展） | `{projectId, patch: {name?, workspaceDir?, localDir?, sandboxLimit?, allowAutoReview?, allowExternalDownload?, goal?, description?, coordinationMode?}}` | 完整更新后的 `Project` |
| `project:setExternalDownload`（修复） | `{projectId, allowExternalDownload: boolean}` | 完整更新后的 `Project`；没有外部成员也能保存，并同步现有外部授权、邀请和本机 joined view |
| `project:setExternalPolicy` | `{projectId, principalId, accessLevel}` | 完整项目。下载副本由项目开关独立控制。 |
| `project:addMember`、`project:updateMemberRole`（扩展） | `{projectId, employeeId, role?: MemberRole}`；update 的 role 必填 | 完整 `Project`；新协调员原子替换其他 AI 协调员，原协调员降为 executor；人类 owner 的 coordinator 角色不变 |
| `link:createInvite`（扩展） | 只接受 `{kind, projectId?, label?, accessLevel?}` | 现有 invite 行加 canonical `accessLevel`；文件能力由档位派生，下载使用项目设置 |
| `link:updateInviteGrant` | `{linkId, accessLevel}` | 更新后的邀请。 |
| `chat:pickAttachments`（新增） | `Conversation` | `{cancelled: boolean, attachments: Attachment[]}`，图片复制后即返回，其他文件完成提取后返回。取消不写入 |
| `chat:stageAttachment`（新增） | `Conversation & {path, name?, mime?, size?}` | `Attachment`；mime/size 由后端重新确定 |
| `attachment:readPreview`（新增） | `{roomId, attachmentId}` | `{id, mime, dataUrl}`；只接受该房间的 image 附件 |
| `chat:send`（扩展） | `Conversation & {text: string, triggerMessageId?, employeeIds?, waitForAll?, delivery?, attachments?: AttachmentInput[], vision?: {employeeId, accountId, modelId, baseUrl}, replyTo?: {messageId, senderName?, excerpt?}}` | 单人运行返回 `{runId, attemptId}`，多收件人另有 `runs` 和 `skippedEmployeeIds`。伙伴私聊仍返回 `{message, delivery: 'local_preview', mirroredMessages}` |
| `chat:listMessages`（扩展） | `Conversation`，分页时传 `page:true`，`before`、`after`、`around` 至多传一个 | 默认 `Message[]`，分页返回 `{messages,pins,older,newer}`，常规每页最多 60 条 |
| `chat:search`（新增） | `{roomId,query,filter,senderId?,limit?,allRooms?,paged?,cursor?,from?,until?}`，筛选值为 `all`、`text`、`file` 或 `image` | 默认 `SearchMatch[]`，分页返回 `{results,nextCursor}` |
| `interaction:respond`（新增） | `interactionId` 加单题 `{selectedIds?,customText?}`，多题用 `answers` 数组按原顺序提交 | 返回 `interactionId`、`status: 'answered'` 和对应单题或多题答案 |
| `runtime:bootstrap`（扩展） | `{}` | 现有快照增加 `pendingInteractions: ChoicePrompt[]`；employees/projects 带新权限字段；activeRuns 带最新 phase/detail/employeeId/employeeName |

`chat:send.text` 可为空，但必须有附件。每条消息[最多 30 个附件](../packages/shared/collaboration-limits.js#L2-L4)，每个不超过 50 MiB。推荐先 stage，再 send `{id}`，避免重复复制。拖拽通过 preload 方法 `window.crewlink.getPathForFile(file: File): string` 获取路径，再 stage。不能用浏览器 File 的非标准 `path` 字段。

桌面粘贴或拖入图片后只显示缩略图。符合现有授权的内部单收件人消息带上 `vision`。主进程核对收件人、账号、模型、地址和房间权限。支持 PNG、JPEG 和 WebP，原图体积规则见 `CHAT_LIMITS.originalImageBytes`。OCR 供检索和文字提取使用，模型拒绝图片时不自动改发文字。

引用只接受当前房间内调用者可见的实际消息，后端重建姓名和最多 1000 字符的摘要，不信任 renderer 提供的显示值。群内附件按文件可见范围保存，不能通过引用把文件内容公开给 chat-only 伙伴。伙伴私聊的本机镜像保留附件绑定；引用在来源消息保留，镜像不跨房间引用原 messageId。

```ts
type SearchMatch = {
  messageId?: string; imported?: boolean; roomId: string; senderId: string; senderName: string;
  createdAt: number; kind: 'text' | 'file' | 'image'; snippet: string;
  matchedField: 'content' | 'name' | 'attachment_text' | 'ocrText';
  attachments: (Pick<Attachment, 'id' | 'name' | 'kind'> & Partial<Attachment> & {
    relPath?: string; versionId?: string; versionNumber?: number;
  })[];
};
```

[消息检索](../packages/runtime/chat-search.mjs)默认只查当前会话，`allRooms:true` 扩至全部可见会话。按消息序号从新到旧匹配，忽略字母大小写，每条消息最多返回一项。`senderId` 使用 `authorPrincipalId`，例如 `local:steward`。消息每页默认 50 条，范围 1–200。`paged:true` 只返回附件摘要。`image` 查图片附件，`file` 和 `all` 还查项目交付。[主进程](../electron/desktop-service.mjs)补充可核验的版本，并在首批结果中按权限、日期和路径匹配主动导入。导入记录有 `imported:true`，没有原消息编号。

## 事件和交互

```ts
// 仍通过 crewlink:event 广播，附带现有 visibilityScope/audience/fileIds。
type ActivityEvent = {
  type: 'activity'; roomId: string; runId: string; employeeId: string; employeeName: string;
  phase: 'thinking' | 'reading_files' | 'using_tool' | 'typing' | 'awaiting_confirmation' | 'idle';
  detail?: string;
};
type ChoiceQuestion = {
  question: string; options: {id: string; label: string; description?: string; recommended?: boolean}[];
  multiSelect: boolean; allowCustom: boolean; recommended?: string;
};
type ChoicePrompt = {
  id: string; kind: 'choice'; roomId: string; runId: string; employeeId: string; employeeName: string;
  status: 'pending' | 'answered' | 'cancelled';
} & (ChoiceQuestion | {question: string; questions: ChoiceQuestion[]});
type InteractionEvent = {type: 'interaction'; interaction: ChoicePrompt; roomId: string; runId: string};
```

[选择题](../packages/runtime/chat-interactions.mjs)每批至少一题，每题至少两个选项，默认单选、允许自填，没有五分钟自动过期。每题至少选择一项或输入允许的自填文本。整批验证通过后结算一次，回答作为工具结果继续原回合。取消运行或关闭运行时结束等待。已完成的问题再次提交返回 `interaction/not-pending`。渲染页重载可从 `pendingInteractions` 恢复待答题，进程重启不恢复旧 Promise。

审批使用 `approval_required` 事件和 `approval:decide`，界面展示 `title, summary, targetLabel, employeeName, employeeId, actionKind`。运行内的申请绑定 `runId` 和 `callId`。原工具等待并在批准后重新校验权限，单次许可仅供原调用使用。同人同路径的并发申请也分别决定。独立文件入口的许可不能与运行内的许可互用。明确选择的项目授权仍可跨运行使用，直至撤销。

`runtime:bootstrap` 的 `pendingApprovals` 和 `pendingInteractions` 提供当前可处理项。按房间、类型和 ID 区分待确认项，回原会话处理。侧栏沿用普通未读和点名。重载可恢复仍在等待的请求。选择和自填草稿只保留在当前窗口内。取消、结束或重启后，旧申请和未消费的单次许可失效，迟到的审批返回 `approval/already-decided`。批准、工具实际派发、工具成功、工作完成是四件事。派发前取消不会记为已写入，派发后结果未知时不自动重放写入。

群内员工收到同事接力或管家指派且成员角色仍有效时，可在最后一轮单独调用 `no_reply({})`。正常完成、空参数、无正文且无其他工具时，运行以 `committed` 和 `reason: 'run/no-reply'` 结束，活动回到空闲，不补问、不回填前文、不落助手气泡。正式委派另按原委派编号结算。私聊和用户直接点名的回合没有该工具。普通空输出仍只补问一次。保留运行和会话的关联及原有可见范围，静默结束不代表业务验收通过。

一次运行的多轮工具调用只持久化一条最终 assistant 消息，thinking、toolCalls、process 汇总在该记录。已有 `text_delta`、`thinking_delta`、`tool_start`、`tool_end`、`run_status` 保留。管家发布项目安排使用 `{type:'message', roomId, message}`，按指定接手人启动运行，沿用原安排作为触发消息，不额外写同文 user 消息。

流式连接的首字或相邻有效分片空闲 120 秒即中止。重试进度通过 `activity` 事件的 `retry: {current, limit, timeout}` 传递。用 `draftStart` 标记草稿起点，`discardDraft` 只撤回本次失败尝试的预览。单模型最多重试 5 次，耗尽后 `run_status` 为 `failed`，原因为 `provider/retries-exhausted`。工具循环暂停复用 `interrupted`，台账原因为 `run/tool-loop-paused`，保留进度并等待用户继续。

项目与本机单文件读取默认 100,000 字符，上限 500,000。批读一次最多 200 个文件，按模型窗口余额分配。已读页在 `files` 中返回 `offset`、`truncated` 和 `nextOffset`，尚未读到的文件在 `deferred` 中返回路径和 `nextOffset: 0`。更新已观察的文件时使用完整文件版本或显式提供的 `expectedSha256`，部分读取不阻止更新。项目整文件覆盖仍需显式提供预期哈希。

## 权限与迁移

- 员工创建、更新及批量修改使用 `EmployeePolicy`，支持 [PRD §4](./PRD.md#4-员工权限与提问) 的四种组合。旧员工 `read_only / ask / smart_review / full_access` 依次对应只读、工作区自动、自动代审、完全访问。新员工默认工作区自动。
- 项目用 `sandboxLimit` 设上限，可选 `inherit`（按员工）、`read_only` 或 `workspace_write`。`allowAutoReview` 默认开启，关闭后由本人处理审批。项目不能提高员工的权限，也不能替员工启用代审。旧项目 `ask / read_only / strict_audit / confirm_write` 使用只读上限并禁用代审，`smart_review / auto_collaborate` 使用工作区可写上限，`inherit` 维持按员工。旧字段仅供读库和备份迁移。聊天附件仍按房间和受众校验。
- 外部三档 `read_only / participate / coordinate` 依次对应「只读」「可读可发言」「可读可发言、可安排」。新档位派生文件能力，旧授权保留原有限制，不能因升级新增读取、修改、安排或下载能力。只有第三档允许修改共享原件并安排本群所有在职员工。外部来源不能使用本机权限或其他项目资源。扩大外部授权须项目发起人显式操作。
- 普通写文件使用新增员工工具 `write_project_file({relPath,text,expectedSha256?})`：新文件独占创建；修改已有文件必须携带读取时 hash，冲突拒绝。写入沿用 pinned-cwd worker；路径越界、软链接和目录替换仍拒绝。无新增删除／任意路径写工具。
- 旧数据库使用安全增列，保留已有消息和项目。旧员工仅在保留完整旧默认工具三项时追加新写工具，明确受限工具列表保持原样。SQLite 迁移在下次打开实际指定 dataDir 时执行；本次没有打开或修改禁止访问的 demo 目录。
- 附件复制到 `<dataDir>/attachments/<sha256(roomId)>/<id>-<safeName>`；元数据存在 `attachments.sqlite`，消息 SQLite 保存 `attachments_json/attachment_text/reply_to_json/process_json`。路径不返回 renderer。
- 附件、项目文件和本机文件通过隔离的 `DocWorkerHost` 读取 Office、PDF、旧版 `.xls/.doc/.ppt`、RTF、兼容的 WPS/ET、ZIP、EML 和 OFD。保留 384 MiB RSS、超时和输入输出限制。Office 附件使用紧凑正文，项目和本机的 OOXML 分页保留结构化 JSON。Excel 原值与公式保持独立，重点单元格附 `mark`，Word 高亮和批注跟随正文。ZIP 仅列目录并摘录最多 32 个不超过 2 MiB 的可读文件，每项最多 2,000 字符，不递归展开子 ZIP。内嵌文档与外包共享 2,000 项和 64 MiB 解压预算，单项上限 20 MiB。
- 聊天附件正文最多 500,000 字符，每份附件在模型提示中默认摘录 32,000 字符，多份附件共享模型剩余输入空间。格式不支持或解析不可用时附件仍可发送，`extractionStatus` 显式说明。
- macOS Vision OCR 通过 Swift 接收已校验的 image bytes（stdin），zh-Hans/en-US，本机离线，6 秒强制超时；不依赖系统时、失败或非 macOS 时正文为空，不伪造识别结果。

- [U-169](./ISSUE-TRACKER.md#u169) 内部群正式委派按接手员工和项目上限取交集。本人在本机交办且来源、成员、项目和受众仍有效时，完全访问员工在 `inherit` 项目中可以使用本机程序。外部联结、伙伴、跨设备或转发来源均不能借此放行。写入结果不明的回执继续限制重复写入。复核身份单独记入 `contextTrace.assignment`。
- 自动代审可与执行共用模型，另发独立请求，仅含审查规则、本轮任务、操作和目标，不提供工具或聊天历史。仍需可代审的低风险操作、匹配任务且置信度至少 0.8，其他情况按原审批流程处理。

<a id="meeting-transcription"></a>

## 会议转写 · [U-168](./ISSUE-TRACKER.md#u168)

- `meeting:transcription({})` 与 `meeting:saveTranscription(patch)` 返回 `{engine,baseUrl,model,language,hasApiKey}`。默认 `local`。云端 `cloud` 使用 HTTPS（本机回环也支持 HTTP），可填基础地址或完整的 `/audio/transcriptions` 地址。模型名可编辑，语言留空自动识别。设置页可额外写入 `apiKey`，省略保留，空串清空。按规范化后的转写地址隔离凭据，密文保存在主进程的 SecretService。密钥不随配置、字幕、纪要或备份返回。
- 默认管家在授权私聊用 `crewlink_get_setup_status({includeMeetingTranscription:true})` 读取 `meetingTranscription`，普通概览省略此项。用 `crewlink_update_meeting_transcription` 只改引擎、地址、模型和语言，密钥仅由用户在设置页管理。
- `meeting:live` 继续分轨采集，云端上传 16 kHz 单声道 WAV。主进程以 Bearer 鉴权，表单含 `file`、`model` 和可选 `language`，不跟随重定向。逐段等候最多 60 秒。聊天听写沿用本机引擎。
- `meeting:stop` 正常收尾，`meeting:cancel({roomId,id})` 停录并取消在途转写。失败原因见 `meeting:poll` 的 `reason`，`meeting:read` 的 `pendingAudio` 为本机待处理段数。主进程在 `meetings.sqlite` 暂存分段。显式调用 `meeting:retry({roomId,id})` 按当前引擎补录，期间 `retrying` 为真。每段字幕与对应音频的清除在同一事务提交。删除会议级联清除剩余分段，备份不携带音频。

## 项目与管家工具

配置工具仅在本机所有者与在职默认管家 `steward` 私聊且内置 `crewlink-setup` 启用时可用，含定时任务。组队还要求内置 `company-steward` 启用。项目操作只允许本机发起、未加入外部成员且仍活跃的项目。项目读写权限、文件授权及外部下载校验保持独立。

- 管家在配置概览读取 `lightMode`，用 `crewlink_update_light_mode({lightMode})` 修改布尔值，与 `operations:device`、`operations:configure` 共用本机配置。
- `crewlink_plan_team` 的 `goal` 只用作首单消息，`projectGoal` 和 `projectDescription` 分别保存项目长期目标和背景，默认均为空。首单由管家发布，交给首位成员，管家是否入群由 `includeSteward` 决定。建群、聘用和首单写入一起提交，启动失败时保留已发出的首单。
- `project:create`、`crewlink_create_project` 和组队建群的 `includeSteward` 默认关闭。新项目 `coordinationMode` 默认 `direct`，由交付人直接交付。`coordinator_summary` 在执行人完成后自动唤起协调员汇总。`off` 取消自动汇总及直交提示。缺少该字段的旧项目按自动汇总读取，成员保持原样。群聊未指定收件人时先选在职协调员，再按成员顺序选首位可用员工。
- `crewlink_create_project` 和 `crewlink_update_project` 支持目录、`goal`、`description`、`coordinationMode`、`sandboxLimit`、`allowAutoReview`、`allowExternalDownload`。目标、背景可传空字符串清除。目录兼容 `workspaceDir` 和 `localDir`。已停用的旧接力轮数不再作为项目参数。
- `crewlink_get_project_detail({projectId})` 与管家 `crewlink_get_setup_status` 中的本机项目包含上述字段、`defaultCoordinationMode`、本机成员和持续授权 `activeGrants`。一次性授权不列入。按 `crewlink_revoke_project_grant({projectId,grantId})` 逐项确认，经 ApprovalGateway 撤销。
- `crewlink_get_company_detail({})` 与管家配置概览的 `company` 返回名称和简介。`crewlink_update_company({name?,description?})` 修改指定字段，空简介可清除。写入遵循员工权限与既有确认流程。
- `crewlink_get_employee_detail({employeeId,projectId?})` 返回完整工作说明、岗位、原始模型绑定与 `effectiveModel`、沙箱范围、审批方式及审批人、思考强度、模板绑定和有效项目工具。空工具沿用标准集，空岗位显示“综合事务协作”。员工创建、更新和批量更新均支持 `sandbox`、`approval`、`reviewer`。变更回执含 `changedFields`、`roleLength`、`personaLength` 和 `skillWarnings`，批量回执按 `changes` 逐人返回。技能引用同时匹配库中的 `id` 与 `name`，已停用和缺失分别提示，不阻止保存。
- [员工详情的 `toolHistory`](../packages/runtime/setup-detail.mjs) 默认查本人私聊，传 `projectId` 时核对项目和成员。按本人直派、同事委派、复核和外部来源各取最近一次可见记录，返回当前有效权限、请求实际提供的工具与调用结果，不返回工具参数或消息正文。
- `crewlink_add_project_member` 管理本机成员与岗位。`crewlink_post_project_message` 通过 `mentionEmployeeId` 指定接手人。`read_chat_attachment` 按当前房间权限读取附件。`ask_user_choice` 等待本人作答。

## 模板与技能

[U-170](./ISSUE-TRACKER.md#u170) 沿用 50 个岗位和原有标识，内置修订号为 14。升级保留本地覆写，已聘员工的定制工作说明仍须显式预览并确认同步。

`employee:update`、`employee:batchUpdate` 及相应管家工具传 `unbindTemplate:true` 后保留当前配置，并将 `templateDetached` 设为真。无模板手工新建员工也不会按同名岗位继承。旧员工未解除绑定时保留原匹配规则。

`template:previewSync({templateKey,patch})` 只读返回 `matched` 和 `skipped`。命中项含 `id`、`name`、`persona.{before,beforeLength,afterLength,changed}`，跳过项提供 `reason`。用户按员工和段落选择后，`template:update` 在 `{templateKey,patch}` 上附加 `syncEmployees:[{id,before,persona}]`，分别传原文与勾选后的完整工作说明。员工不再匹配或原文变化时返回 `template/sync-conflict`。省略列表只更新模板。

本机同步技能的名称、简介和正文由源文件管理，正文写入返回 `skill/synced-readonly`。内置技能可编辑并恢复默认。`skill:save` 只接收 `id`、`content` 和 `enabled`，移除 `skill:setAssignment`。同步扫描按显式目录顺序处理，默认先扫描 `~/.agents/skills`，再查 `~/.claude/skills`、`~/.codex/skills`、`~/.config/magpie/library/skills` 和附加目录；同名技能由先扫描者生效，旧同步副本记录在归并后删除。

所有本方员工共用已启用技能的编号、名称与简介，包括由外部伙伴触发的运行。只有调用 `read_skill({skillId})` 才会返回正文。已停用项返回 `skill/not-found`，退役项按旧版逻辑跳过。管理工具、伙伴及文件权限仍独立校验。

员工、模板和组队的 IPC 与配置工具均不接受技能清单或调用模式字段。配置概览与员工详情不再返回技能清单。旧 SQLite 和备份中的员工、模板技能关联及技能作用范围、调用模式、共享标记均忽略，备份中自定义和导入技能仍按原规则停用。分享包导出的 `skillIds` 仅表示本次选中的导出内容。

## 每轮上下文

[U-169](./ISSUE-TRACKER.md#u169) 允许 `knowledge:save` 保存超过 4,000 字符的手动记忆。组装请求先为工具、工作说明、项目名称、目标、背景及可见的常驻项目规则预留预算，再放入历史等资料。核心指令本身超窗时，以 `knowledge/core-window` 报错，不发送缺少核心要求的请求。

`contextTrace` 保留 `items`、`fixedCount`、`recentCount` 和 `windowLimited`。新增 `entries`，每项包含 `key,label,status,chars,tokens,reason?`。状态为 `injected`、`truncated`、`skipped` 或 `empty`。覆盖身份、工作说明、格式优先规则、公司与项目资料、成员、协作规则、技能目录（`skills.onDemand`）、常驻与召回知识、历史和本次附件。每份附件区分原图、文字、识别文字，旧记录中的 `ocrFallback` 表示当时曾改用识别文字。清单只保存元数据，知识保留版本引用，历史召回保留消息编号。

`window` 提供模型窗口 `contextWindow`、缩减阈值 `check`、硬上限 `hard`、实际发出请求的估算 `estimatedTokens`、缩减标志 `reduced`、溢出重试次数及工具历史压缩标志。仅实际注入的固定知识计入 `fixedCount`。活动事件随清单变化更新，最终消息保留最后一次请求的清单。旧消息缺少新增字段时沿用原展示。模型历史中的本机所有者显示为“老板”。

### U-136 会话压缩

- `operations:device` 返回 `compaction`。`operations:configure` 接收同名部分更新。默认值为 `{enabled:true, lightPercent:80, aiPercent:85, model:null, targetMinPercent:30, targetMaxPercent:40}`。整数百分比满足 `0 < targetMinPercent <= targetMaxPercent < lightPercent < aiPercent < 100`。模型为已启用账户中的 `{providerAccountId,modelId}`，传 `null` 恢复跟随员工。沿用原有 IPC 白名单、发送方和所有者校验。
- 默认管家在授权私聊通过 `crewlink_get_setup_status({})` 读取 `compaction`，通过 `crewlink_update_compaction` 修改相同字段。用 `followEmployee:true` 恢复跟随，与 `model` 互斥。只读、未授权或确认期间配置已变化时不写入。返回内容不包含密钥和连接地址。
- `knowledge:status({roomId,employeeId?})` 返回可选员工、当前员工、模型、窗口和占用。用 `occupancySource` 区分最近请求 `request` 和会话文字 `history` 的估算。另含 `active,restored,compacting,checkpointTooLarge,summary,createdAt,beforeTokens,afterTokens,releasedTokens,sources,fileSources`。选择员工时重新核验权限。沿用 `knowledge:search` 检索当前所有者可见原文。
- `knowledge:compress({roomId,employeeId})` 手动整理或更新，`cancel:true` 取消该员工正在进行的手动整理。无员工编号的旧调用保留原先的本地摘录行为。`knowledge:restore({roomId,employeeId?})` 恢复对应员工的可见记录。自动整理在原运行内发出 `activity` 事件，`phase` 为 `compacting`，停止沿用 `chat:cancelRun`。不发送摘要正文增量，不产生助手气泡。
- `contextTrace.window` 增加 `modelId,usable,ai,checkpointVersion`，`history.checkpoint` 只记摘要计量。用量尝试标记 `purpose:compact`，审计动作为 `compact`。本地 `knowledge.sqlite` 中的 `knowledge_handoffs` 按请求人、会话、员工保存摘要、来源引用、可见性指纹和计量。检查点按版本写入，晚返回的结果不能覆盖恢复操作或更新的摘要。既有消息、工具账本、原文件和长期记忆不做替换。

## 旧数据兼容

- 旧版 `disabled` 员工保持停用，缺失状态按在职处理。
- 旧库的 `workspace.memories` 保留在原库，不再写入、召回或导出。旧备份中的同名数组恢复时忽略，原备份保持不变。当前知识库继续使用 `knowledge_entries`。
- 桌面模型配置使用 `provider:saveAccount`、`provider:discoverAccount` 和 `defaultModel:save`。仅实际存在旧配置时迁移账户并移除旧 JSON 字段。新空间及只有偏好的恢复空间不创建默认账户。`provider:save`、`provider:discover` 及模型组合管理接口已移除。
- 有效旧组合绑定按存储顺序转换到首个可用的具体模型，旧表留存。无可用成员的员工沿用默认模型，无可用默认模型时需重新配置。运行时仅对已选的单个模型执行重试。

## 验证记录

[Wave 1 验证](wave1-validation.md)、[初审](wave1-review-r1.md)与[复验](wave1-review-r2.md)保留早期结果。方案 A 的分项验证见[本批复测](./ISSUE-TRACKER.md#office-results)。
