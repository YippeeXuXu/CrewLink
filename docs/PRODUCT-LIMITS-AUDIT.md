# CrewLink 产品限制清单

> 以下为修改前的源码审查。C 类的后续变更见 [U-169 复核](#u169-review)。[逐项处理结果](#limits-outcomes)列出本次改动及保留理由，[问题台账](./ISSUE-TRACKER.md#limits-work)记录验证与未验范围。

**建议优先处理漏数据、已获授权却无法继续、长内容被截断这三类问题。** 团队站点的第 2,001 个业务编号和第 5,001 条消息最容易验证。员工正式委派和改稿再审未发现统一轮数上限。副手复核、重复工具暂停和长回复补全各有独立限制。

按用户路径归纳 **52 项**，其中 12 项可能中断工作或遗漏结果，19 项涉及操作和跨端差异，21 项为资源保护、业务边界及容易误读的数字。条目数不等于待修问题数。

基于 `9ac98d2` 核对桌面、手机、主进程、员工运行时、文件处理、跨设备和团队站点的代表性规则。只记录现象和建议，未改产品，未做实机或真实模型复现。链接指向仓库相对路径，行号以该提交为准。图片引导另标后续变化。

按用户路径合并同一条规则。未标可调的数值为源码固定值。可调指找到了设置或调用参数，未实测写入与回读。字符按程序字符串长度计，容量按代码区分 MiB 与字节。建议优先复用现有分页、队列、授权和回执，避免增加一批设置项。

## A　会中断工作或让结果缺失

| 编号与场景 | 实际触发和影响 | 处理建议 | 源码行号 |
| --- | --- | --- | --- |
| A01 团队站点漏发业务数据 | 发布或刷新只读看板时，界面说编号留空代表全部。后台只读取默认第 1 批，超过 2,000 个有效编号时会漏掉后续数据。指定后面的编号也可能得到空表。 | 按授权范围读取全部批次，再按编号筛选。发布前核对数量，前 2,001 项应完整可见。 | [TeamSite 22–40](../apps/desktop/TeamSite.jsx#L22-L40) · [team-routes 31–41](../electron/team-routes.mjs#L31-L41)、[74–77](../electron/team-routes.mjs#L74-L77)、[201–215](../electron/team-routes.mjs#L201-L215) · [business-apps 110–124](../packages/runtime/business-apps.mjs#L110-L124) |
| A02 团队站点看不到新消息 | 桌面每次从最早记录开始，按升序每页至多 100 条，累计达到 5,000 条就结束。即使发送成功，重新加载仍可能不显示新消息。 | 先读最新一页，向上翻旧记录。用第 5,001 条收发验证。 | [TeamSite 117–124](../apps/desktop/TeamSite.jsx#L117-L124)、[185–192](../apps/desktop/TeamSite.jsx#L185-L192) · [server/store.mjs 133–143](../server/store.mjs#L133-L143) · [server/validation.mjs 25–34](../server/validation.mjs#L25-L34) |
| A03 副手只能派一次 | 一次员工运行内，`delegate_review` 只接受一批 1–10 题，每题最多 64,000 字符。第一次调用通过校验就占用名额，失败后再试或改稿后补问都可能报权限不足。 | 按问题、材料版本和回执识别重复。允许新问题、修订及明确未开始的任务继续。副手开关和模型可选，次数固定。 | [agent-engine 681–685](../packages/runtime/agent-engine.mjs#L681-L685)、[890–919](../packages/runtime/agent-engine.mjs#L890-L919)、[1837–1845](../packages/runtime/agent-engine.mjs#L1837-L1845) · [OperationsPanel 242–245](../apps/desktop/OperationsPanel.jsx#L242-L245) |
| A04 副手查到一半失去工具 | 允许副手读资料时，每题最多 2 批读取，每批最多 10 次调用。预算耗尽后模型拿不到读工具，超批则报错。单题获得执行位置后还限时 5 分钟。 | 保留只读范围和并发保护，按材料是否读完继续。超时单独说明，别归成无权操作。 | [agent-engine 923–928](../packages/runtime/agent-engine.mjs#L923-L928)、[938–956](../packages/runtime/agent-engine.mjs#L938-L956)、[967–992](../packages/runtime/agent-engine.mjs#L967-L992) |
| A05 副手结论被切短 | 副手收到的原任务只取前 64,000 字符，插话累积后的末尾可能丢失。回传只取前 8,000 字符，成功标记不体现删节。 | 传递最新补充，长结果可分段取回，明确标出未包含范围。 | [agent-engine 328–331](../packages/runtime/agent-engine.mjs#L328-L331)、[926–935](../packages/runtime/agent-engine.mjs#L926-L935)、[2147–2151](../packages/runtime/agent-engine.mjs#L2147-L2151) |
| A06 有进展的长答复也会停 | 同一运行遇到长度截断或空回答，共享 1 次自动补全机会。再次截断时提示用户发「继续」，有前文的续写阶段还会撤下工具。 | 空答和长度截断分开处理。仍有新增正文时继续，允许用户停止，防止重做已完成操作。 | [agent-engine 1476](../packages/runtime/agent-engine.mjs#L1476)、[1836](../packages/runtime/agent-engine.mjs#L1836)、[1890–1900](../packages/runtime/agent-engine.mjs#L1890-L1900)、[2030–2037](../packages/runtime/agent-engine.mjs#L2030-L2037) |
| A07 工具重复会暂停整项工作 | 相同工具、参数、成败和返回内容连续 3、5、8 次会提示，连续 12 次或两项交替 6 轮就暂停，需用户续办。返回内容改变会重置记录。等待同一后台任务时也可能命中。 | 区分等待回执与原地重复。等待中的任务按状态变化唤醒，保留无进展提醒。这里没有主工具调用总次数限制。 | [tool-loop 7–45](../packages/runtime/tool-loop.mjs#L7-L45) · [agent-engine 1874–1883](../packages/runtime/agent-engine.mjs#L1874-L1883)、[2046–2054](../packages/runtime/agent-engine.mjs#L2046-L2054)、[2063](../packages/runtime/agent-engine.mjs#L2063) |
| A08 管家确认后同轮不能再改配置 | 需要确认的「组队并派首单」把本轮设置状态设为关闭。确认、拒绝或确认后方案有变化，都没看到与普通配置操作相同的恢复步骤。随后其他设置写入会被拒绝，读取仍能用。 | 让状态只覆盖等待确认期间。保留已建群、已派首单的回执，避免重复创建。 | [team-setup 141–181](../packages/runtime/team-setup.mjs#L141-L181) · [setup-tools 266–300](../packages/runtime/setup-tools.mjs#L266-L300)、[319–331](../packages/runtime/setup-tools.mjs#L319-L331) · [agent-engine 650–659](../packages/runtime/agent-engine.mjs#L650-L659) |
| A09 长附件的「全文」不全 | 文本先读前 2 MiB，再存最多 50 万字符，办公文档及图片识别文字也最多存 50 万字符。`read_chat_attachment` 叫「读全文」，实际只收附件编号，没有续读参数。部分本人直派可获原件临时只读路径，委派和副手没有同等入口。 | 按原授权支持附件分段读取，标明已读范围。区分提取不全与原件丢失。 | [chat-attachments 79–96](../packages/runtime/chat-attachments.mjs#L79-L96)、[211–215](../packages/runtime/chat-attachments.mjs#L211-L215) · [agent-engine 578–598](../packages/runtime/agent-engine.mjs#L578-L598)、[674–675](../packages/runtime/agent-engine.mjs#L674-L675) |
| A10 手机照片未走模型看图 | 手机一次取 1 张，源图最多 25,000,000 字节，最长边缩到 1,280 像素以内，转 JPEG 后最多 1,050,000 字节。发送只带附件编号，没有视觉模型绑定。模型只获附件信息和可提取文字，不能据此看颜色、布局。 | 明确展示发送方式。需要识图时沿用桌面同一收件人、模型和授权校验。 | [companion/web/app.mjs 259–285](../companion/web/app.mjs#L259-L285) · [companion-access 86–99](../packages/runtime/companion-access.mjs#L86-L99) · [desktop-service 183–184](../electron/desktop-service.mjs#L183-L184)、[628–636](../electron/desktop-service.mjs#L628-L636) · [agent-engine 1375–1385](../packages/runtime/agent-engine.mjs#L1375-L1385) · [chat-attachments 305–315](../packages/runtime/chat-attachments.mjs#L305-L315) |
| A11 代审模型可能漏掉关键条件 | 用户原任务只取开头 2,000 字符交给自动代审。若签批对象、限制或后续修改写在末尾，裁判可能看不到。 | 让裁判拿到与本次操作相关的完整授权依据和最新更正。依据不足仍交本人判断。代审模型可选，截取值固定。 | [operations 139–153](../packages/runtime/operations.mjs#L139-L153) · [capability-tools 169–178](../packages/runtime/capability-tools.mjs#L169-L178)、[243–251](../packages/runtime/capability-tools.mjs#L243-L251) · [OperationsPanel 89–90](../apps/desktop/OperationsPanel.jsx#L89-L90) |
| A12 长用后可能无法迁移 | 可迁移表合计超过 25 万条，或扫描累计、最终序列化数据超过 64 MiB，备份会被拒绝。单个业务应用却可累积到 100 万条，日常能保存不保证能迁移。 | 导出前显示占用，支持分块并校验完整性，恢复继续隔离原资料。 | [profile-snapshot 20–24](../packages/runtime/profile-snapshot.mjs#L20-L24)、[88–100](../packages/runtime/profile-snapshot.mjs#L88-L100)、[177–179](../packages/runtime/profile-snapshot.mjs#L177-L179) · [profile-backup 35–38](../packages/runtime/profile-backup.mjs#L35-L38)、[71–75](../packages/runtime/profile-backup.mjs#L71-L75) · [business-apps 201–208](../packages/runtime/business-apps.mjs#L201-L208) |

## B　建议简化的操作和跨端差异

| 编号与场景 | 实际触发和影响 | 处理建议 | 源码行号 |
| --- | --- | --- | --- |
| B01 桌面长消息和转发 | 主输入框、草稿与单条消息上限 64,000 字符，粘贴时就可能少一截。合并转发最多选 1,000 条，附言 1,000 字符，合并后仍限 64,000。 | 保留完整输入，超出时说明缺口，支持按原顺序分段。转发继续检查受众。 | [ChatPane 629–638](../apps/desktop/ChatPane.jsx#L629-L638)、[1006](../apps/desktop/ChatPane.jsx#L1006) · [ipc-router 234–239](../electron/ipc-router.mjs#L234-L239) · [outbox-routes 16–25](../electron/outbox-routes.mjs#L16-L25) · [chat-forward 50–54](../electron/chat-forward.mjs#L50-L54) |
| B02 点名与多人投递 | 桌面建群成员数组默认可到 1,000，单条点名或全体上限 100 名。任何一人缺可用模型会先进入配置。后台也会先准备全批，再启动。 | 发送前标明谁收不到及原因，支持按原名单分批，避免悄悄漏人。 | [ipc-router 12–14](../electron/ipc-router.mjs#L12-L14)、[198](../electron/ipc-router.mjs#L198)、[238](../electron/ipc-router.mjs#L238) · [ChatPane 258–266](../apps/desktop/ChatPane.jsx#L258-L266)、[632–642](../apps/desktop/ChatPane.jsx#L632-L642) · [agent-engine 1261–1278](../packages/runtime/agent-engine.mjs#L1261-L1278) |
| B03 待发容量 | 每会话 100 条，整个待发库 1,000 条。会话满有明确提示，总库满会显示笼统的保存失败，草稿留在输入区。 | 说明哪个队列已满，沿用已有待发管理，别让用户反复点发送。 | [collaboration-limits 2–4](../packages/shared/collaboration-limits.js#L2-L4) · [ChatPane 648–660](../apps/desktop/ChatPane.jsx#L648-L660) · [outbox-routes 166–171](../electron/outbox-routes.mjs#L166-L171) |
| B04 带图插话 · 基线已变化 | 该提交的草稿直接插话限纯文字。带图要先排队再引导单人。后续版本 `eb57b96` 已验证带图草稿直接插话与待发引导两条路径。 | 按新版回归两条路径，核对只发一次、收件人和图片不变。此项不列为新版待修。 | [ChatPane 583–584](../apps/desktop/ChatPane.jsx#L583-L584)、[920–923](../apps/desktop/ChatPane.jsx#L920-L923)、[1019](../apps/desktop/ChatPane.jsx#L1019) · [use-chat-outbox 21–24](../apps/desktop/use-chat-outbox.js#L21-L24) · [outbox-routes 189–193](../electron/outbox-routes.mjs#L189-L193) · [agent-engine 2115–2142](../packages/runtime/agent-engine.mjs#L2115-L2142) |
| B05 桌面图片发给模型 | 原图限单个本方员工、无外部成员的会话、PNG/JPEG/WebP、最多 8 张且合计不超过 24 MiB。不满足时可能整批只用识别文字。模型明确不支持看图时也会回退。 | 说明是哪一项触发，能分批时允许按原收件人分批。保留原图去向和模型变更校验。 | [ChatPane 267–281](../apps/desktop/ChatPane.jsx#L267-L281)、[981–990](../apps/desktop/ChatPane.jsx#L981-L990) · [chat-attachments 271–286](../packages/runtime/chat-attachments.mjs#L271-L286) · [agent-engine 796–806](../packages/runtime/agent-engine.mjs#L796-L806)、[1375–1385](../packages/runtime/agent-engine.mjs#L1375-L1385) |
| B06 答题与手机回看 | 桌面一次 1–12 题，每题 2–12 项，题干 2,000 字符，自填 64,000。手机任务和自填各限 4,000，仅显示最近 12 条、每条前 2,000 字符，待答和可处理审批各取前 8 项。 | 手机按需展开和翻页，长答案保留原文。保留题号、选项与完整提交校验。 | [chat-interactions 6–28](../packages/runtime/chat-interactions.mjs#L6-L28)、[56–66](../packages/runtime/chat-interactions.mjs#L56-L66) · [companion-access 34–53](../packages/runtime/companion-access.mjs#L34-L53)、[59–77](../packages/runtime/companion-access.mjs#L59-L77)、[86–88](../packages/runtime/companion-access.mjs#L86-L88) · [companion/web/index.html 44](../companion/web/index.html#L44) |
| B07 独立讨论 | 可带入 20 条消息、选 10 人、提问 16,000 字符。每人收到的材料、个人历史和问题合计超过 512,000 字符会失败，每人 5 分钟。临时话题满 100 个会移除最早插入项。 | 按窗口整理旧材料，临时话题移除前提示保留。没有固定讨论轮数，独立讨论仍不执行工具。 | [collaboration-limits 8–10](../packages/shared/collaboration-limits.js#L8-L10) · [discussion-routes 16](../electron/discussion-routes.mjs#L16)、[87–112](../electron/discussion-routes.mjs#L87-L112) · [agent-engine 875–888](../packages/runtime/agent-engine.mjs#L875-L888) |
| B08 管家组队 | 一次组队派首单最多 6 个岗位，多人须提供项目名。批量改员工另可选 1,000 人。6 人只限这一工具。 | 可复用现有成员批量处理和一次方案确认，按原首单回执防重。 | [setup-tools 64–80](../packages/runtime/setup-tools.mjs#L64-L80) · [team-setup 67–82](../packages/runtime/team-setup.mjs#L67-L82) |
| B09 查资料后再交付 | 网页、外部服务或联网命令返回后，本轮记录已读外部资料。一般权限下本机写入、新命令会受限，管家设置写入及副手也受影响。本人直派的项目写工具另有判断。 | 让员工看到仍可用的交付路径。区分老板原已授权的任务和资料中的新指令，禁止资料自行扩大权限。 | [capability-tools 55–58](../packages/runtime/capability-tools.mjs#L55-L58)、[138–141](../packages/runtime/capability-tools.mjs#L138-L141)、[268–274](../packages/runtime/capability-tools.mjs#L268-L274) · [agent-engine 323–326](../packages/runtime/agent-engine.mjs#L323-L326)、[343–346](../packages/runtime/agent-engine.mjs#L343-L346)、[890–894](../packages/runtime/agent-engine.mjs#L890-L894) · [setup-tools 283–285](../packages/runtime/setup-tools.mjs#L283-L285) |
| B10 接手人查公开资料 | 正式项目委派及管家转派会先返回本地工具清单，未加入网页搜索和外部服务工具。原任务要求调研时，接手人可能不能自己查。 | 派出前提示缺少的能力。仅对已有授权的本方公开只读查询评估放行，避免把本机完全访问传给同事。 | [capability-tools 36–53](../packages/runtime/capability-tools.mjs#L36-L53)、[92–102](../packages/runtime/capability-tools.mjs#L92-L102) · [permission-policy 7–27](../packages/runtime/permission-policy.mjs#L7-L27) · [agent-engine 1300–1318](../packages/runtime/agent-engine.mjs#L1300-L1318) |
| B11 外部服务读写 | MCP 写入只提供创建草稿，须原任务含「草稿」或英文 draft。读取要求主题是原文连续片段。通常还须单次确认，同义表达和相对日期可能被拒。 | 用确认界面展示实际动作、对象和范围，减少对指定措辞的依赖。保留外发、密钥和敏感操作保护。 | [capability-tools 95–104](../packages/runtime/capability-tools.mjs#L95-L104)、[159–166](../packages/runtime/capability-tools.mjs#L159-L166)、[233–258](../packages/runtime/capability-tools.mjs#L233-L258) |
| B12 语义检索遗漏旧知识 | 文字匹配未填满时，语义检索只看未命中的前 16 项，每项和问题只取前 700 字符，超时 2.5 秒或忙时跳过，最多补 4 项。轻量模式和自动接力不启用该补充。 | 在已授权范围分段检索，说明实际覆盖。语义检索和轻量模式可开关，候选数固定。 | [knowledge-store 445–449](../packages/runtime/knowledge-store.mjs#L445-L449)、[463–476](../packages/runtime/knowledge-store.mjs#L463-L476)、[504–506](../packages/runtime/knowledge-store.mjs#L504-L506) · [semantic-recall 72–94](../packages/runtime/semantic-recall.mjs#L72-L94) · [knowledge-routes 18–19](../electron/knowledge-routes.mjs#L18-L19) |
| B13 技能编辑与分享 | 编辑框允许 262,144 字符，保存却按 UTF-8 最多 256 KiB。分享包单项技能正文又限 65,536 字符，每包 24 个岗位、32 项技能、合计 512 KiB。 | 保存及导出前按实际字节预估，避免中文内容写完才被拒。保留私密资料检查。 | [SkillsPanel 101](../apps/desktop/SkillsPanel.jsx#L101) · [skill-registry 9](../packages/runtime/skill-registry.mjs#L9)、[45–56](../packages/runtime/skill-registry.mjs#L45-L56) · [exchange 6–8](../packages/runtime/exchange.mjs#L6-L8)、[40–58](../packages/runtime/exchange.mjs#L40-L58)、[86–92](../packages/runtime/exchange.mjs#L86-L92) |
| B14 生图与改图 | 内部会话一次只能有一个生成任务。描述 4,000 字符，参考图和结果要求静态 PNG，不超过 8 MiB、宽高各不超过 4,096 像素。120 秒超时。 | 繁忙时排队，输入可按需转换。超时先核对服务状态，避免重复收费。 | [ImageStudio 13](../apps/desktop/ImageStudio.jsx#L13)、[33](../apps/desktop/ImageStudio.jsx#L33)、[122](../apps/desktop/ImageStudio.jsx#L122) · [image-routes 24–26](../electron/image-routes.mjs#L24-L26)、[34–49](../electron/image-routes.mjs#L34-L49)、[119–123](../electron/image-routes.mjs#L119-L123)、[149–163](../electron/image-routes.mjs#L149-L163) |
| B15 会议记录和派发 | 一次导入 5,000 段、25 万字符，一场最多 4 万段、200 万字符。笔记、纪要各 64,000，派发加上说明后仍限 64,000。模型纪要过长会失败，无已有纪要时可生成本地稿。 | 自动分批导入，派发前按实际总长检查。保留原始字幕，标明本地稿来源。 | [meeting-routes 15–24](../electron/meeting-routes.mjs#L15-L24)、[55–56](../electron/meeting-routes.mjs#L55-L56) · [meeting-store 9–10](../packages/runtime/meeting-store.mjs#L9-L10)、[137](../packages/runtime/meeting-store.mjs#L137)、[169–179](../packages/runtime/meeting-store.mjs#L169-L179) · [meeting-notes 325–339](../packages/runtime/meeting-notes.mjs#L325-L339) · [desktop-service 203–208](../electron/desktop-service.mjs#L203-L208) |
| B16 业务表跨端发布 | 本机业务表可有 50 个扩展字段，单项 4,000 字符。站点填报最多 20 个字段、单项 500 字符，字段名还有范围要求。只读快照另限 5,000 行、32 列、文本格 500 字符。 | 选表时列出无法发布的字段与原因，按获准字段生成。别把本地保存成功当作站点发布成功。 | [BusinessDesigner 82–88](../apps/desktop/BusinessDesigner.jsx#L82-L88) · [business-apps 27–31](../packages/runtime/business-apps.mjs#L27-L31) · [server/publications.mjs 4–13](../server/publications.mjs#L4-L13)、[26–37](../server/publications.mjs#L26-L37)、[48–55](../server/publications.mjs#L48-L55) · [team-routes 31–41](../electron/team-routes.mjs#L31-L41) |
| B17 跨设备消息被略过 | 跨设备同步只传符合授权的文字。带附件的整条消息、超过 65,000 字符的文本都不会加入批次，进度仍会推进。普通桌面输入先受 64,000 限制，长员工回复则可能触发。 | 发送端显示未同步范围，避免误认为对方已收到。附件须另核分享权限。 | [partner-project 110–131](../packages/p2p/partner-project.mjs#L110-L131)、[140–156](../packages/p2p/partner-project.mjs#L140-L156) · [partner-routes 9](../electron/partner-routes.mjs#L9)、[19–23](../electron/partner-routes.mjs#L19-L23) · [ChatPane 632](../apps/desktop/ChatPane.jsx#L632) |
| B18 站点附件和消息 | 团队站点单条消息 8,000 字符。站点网页附件非空、单个最多 4 MiB，列表仅取最近 200 个。桌面聊天的 50 MiB 规则不适用于站点。 | 上传前说明对应站点限额，旧附件用分页访问，继续检查下载权。 | [TeamSite 188–192](../apps/desktop/TeamSite.jsx#L188-L192) · [server/web/app.js 279–300](../server/web/app.js#L279-L300) · [server/store.mjs 138–159](../server/store.mjs#L138-L159) |
| B19 置顶和自定义指令 | 桌面每群最多置顶 20 条，最多保存 500 组消息置顶，置顶会话最多 1,000 个。快捷指令 20 条，名称 40、正文 4,000 字符。 | 按使用量决定是否移除数量限制。保留排序和搜索，避免超过上限才报保存失败。 | [ChatPane 685–698](../apps/desktop/ChatPane.jsx#L685-L698) · [ChatPreferences 68–69](../apps/desktop/ChatPreferences.jsx#L68-L69) · [ipc-router 181](../electron/ipc-router.mjs#L181) |

## C　资源保护、已定业务边界和容易误读的数字

| 编号与场景 | 实际触发和影响 | 处理建议 | 源码行号 |
| --- | --- | --- | --- |
| C01 正式委派与复审 | 本人点名可派活，员工正文提及不启动同事。正式委派不派给自己或正在等待的上级，同一未完委派去重。回传给派出人，新稿可再审，复核只读。 | 保留防互等和回执去重。同批结果等齐再回，不能按参加过或修订次数停工。 | [delegation 37–40](../packages/runtime/delegation.mjs#L37-L40)、[59–76](../packages/runtime/delegation.mjs#L59-L76)、[91–98](../packages/runtime/delegation.mjs#L91-L98)、[183–200](../packages/runtime/delegation.mjs#L183-L200)、[213–220](../packages/runtime/delegation.mjs#L213-L220) · [agent-engine 1529–1531](../packages/runtime/agent-engine.mjs#L1529-L1531) |
| C02 旧版手动接力 | `maxHops` 默认 16，可设 1–64，仅在有上级、无启动消息且非正式委派的旧路径检查。`maxConsecutiveTurns` 是别名。产品入口中未找到 `handoffRun` 的直接调用。 | 界面、管家均有设置。可优先核查兼容需求，避免让旧字段误导日常用户。 | [collaboration-limits 5–7](../packages/shared/collaboration-limits.js#L5-L7) · [Workbench 77–78](../apps/desktop/Workbench.jsx#L77-L78) · [setup-tools 19–22](../packages/runtime/setup-tools.mjs#L19-L22)、[86](../packages/runtime/setup-tools.mjs#L86) · [agent-engine 1300–1306](../packages/runtime/agent-engine.mjs#L1300-L1306)、[2109–2113](../packages/runtime/agent-engine.mjs#L2109-L2113) |
| C03 并发和顺序 | 轻量模式默认关，打开后同时运行 12 项，单项读取并发由 10 降至 4。副手和独立讨论共用的并发从 24 降到 8。超出等空位，写入和交互通常按序。 | 保留排队和资源保护。界面可切换轻量模式，管家设置工具未见对应写入口。 | [OperationsPanel 83–84](../apps/desktop/OperationsPanel.jsx#L83-L84) · [operations 44–46](../packages/runtime/operations.mjs#L44-L46) · [agent-engine 678–685](../packages/runtime/agent-engine.mjs#L678-L685)、[939–949](../packages/runtime/agent-engine.mjs#L939-L949)、[1396–1399](../packages/runtime/agent-engine.mjs#L1396-L1399)、[1457–1461](../packages/runtime/agent-engine.mjs#L1457-L1461) · [agent-context 194–204](../packages/runtime/agent-context.mjs#L194-L204) · [setup-tools 40–80](../packages/runtime/setup-tools.mjs#L40-L80) |
| C04 停止与重新投递 | 停止会暂停相关待发，普通投递不能越过同收件人的早先消息。多人或绑定文件版本不能拆成一次单人引导。结果待核实不自动重发。 | 保留原队序、原收件人、版本和回执。用户可手动继续。 | [ChatPane 617–627](../apps/desktop/ChatPane.jsx#L617-L627)、[920–925](../apps/desktop/ChatPane.jsx#L920-L925) · [outbox-routes 183–201](../electron/outbox-routes.mjs#L183-L201) |
| C05 模型请求重试 | 默认 120 秒没有新增正文、思考或工具参数时中断当次请求。网络、408、429、5xx 等可重试故障最多再试 5 次。上下文被拒、尚未输出时，同一模型窗口状态另可缩减 3 次。 | 保留网络退避和取消。与员工工具调用或改稿轮数分开显示。 | [agent-engine 210](../packages/runtime/agent-engine.mjs#L210)、[807–818](../packages/runtime/agent-engine.mjs#L807-L818)、[829–845](../packages/runtime/agent-engine.mjs#L829-L845) · [stream-attempt 17–33](../packages/runtime/stream-attempt.mjs#L17-L33)、[48–53](../packages/runtime/stream-attempt.mjs#L48-L53) · [model-window 51–57](../packages/runtime/model-window.mjs#L51-L57) |
| C06 模型上下文与输出 | 按模型、账号、默认 256,000 token 顺序选窗口。预算预留输出，Anthropic 默认 32,768，其余 65,536。常规兼容接口未显式指定时会移除输出上限参数。 | 保留预算并显示来源。这些默认值不能直接当成全部模型的实际输出限制。 | [provider-registry 63–70](../packages/runtime/provider-registry.mjs#L63-L70)、[94–100](../packages/runtime/provider-registry.mjs#L94-L100)、[275–278](../packages/runtime/provider-registry.mjs#L275-L278) · [model-window 4–15](../packages/runtime/model-window.mjs#L4-L15) |
| C07 自动整理与资料取舍 | 按可用输入预算计，默认 80% 开始精简、85% 触发模型整理，目标区间 30%–40% 取中点，硬线 95%。空间不足时工作说明、项目背景、技能目录可能整项跳过。 | 界面和管家可调开关、模型和比例，95% 固定。保留本轮实际使用记录，重点提示未送入的长期要求。 | [compaction 1–8](../packages/shared/compaction.js#L1-L8) · [model-window 11–15](../packages/runtime/model-window.mjs#L11-L15)、[65–76](../packages/runtime/model-window.mjs#L65-L76) · [agent-engine 1581–1615](../packages/runtime/agent-engine.mjs#L1581-L1615)、[1696–1709](../packages/runtime/agent-engine.mjs#L1696-L1709) · [OperationsPanel 185–204](../apps/desktop/OperationsPanel.jsx#L185-L204) · [setup-tools 49–53](../packages/runtime/setup-tools.mjs#L49-L53) |
| C08 聊天分页与记忆 | 桌面聊天每页 60 条，搜索界面每页 50。历史检索按最近 200 条分区，旧消息仍会查。关联资料按模型窗口分 8、10、12 项召回，近期对话另按剩余空间选择。 | 保留分页和相关性排序。以上均不删除旧消息，不等于模型只读最近 60 或 200 条。 | [desktop-service 472–490](../electron/desktop-service.mjs#L472-L490) · [ChatParts 584](../apps/desktop/ChatParts.jsx#L584) · [knowledge-history 8–18](../packages/runtime/knowledge-history.mjs#L8-L18)、[124–146](../packages/runtime/knowledge-history.mjs#L124-L146) · [knowledge-store 427](../packages/runtime/knowledge-store.mjs#L427)、[458–476](../packages/runtime/knowledge-store.mjs#L458-L476) · [recall-pure 48–49](../packages/memory/recall-pure.js#L48-L49) |
| C09 桌面附件和读取 | 每条 30 个附件，每个 50 MiB。初始请求每附件默认预览 32,000 字符，窗口紧张可再缩短。项目和本机文件单页默认 10 万、最多 50 万字符，可续读，批读最多 200 份。 | 保留单次资源预算，自动接着读其余部分。聊天附件缺少续读的情况见 A09。 | [collaboration-limits 2–4](../packages/shared/collaboration-limits.js#L2-L4) · [ChatPane 534–535](../apps/desktop/ChatPane.jsx#L534-L535) · [chat-attachments 305–315](../packages/runtime/chat-attachments.mjs#L305-L315) · [agent-engine 1491–1507](../packages/runtime/agent-engine.mjs#L1491-L1507) · [capability-tools 33–34](../packages/runtime/capability-tools.mjs#L33-L34) · [file-tool-options 7–14](../packages/runtime/file-tool-options.mjs#L7-L14)、[55–69](../packages/runtime/file-tool-options.mjs#L55-L69) |
| C10 项目文件清单 | 员工默认每页 50 项、最多 1,000 项，列表还有约 6,000 字符的页内预算。单次遍历到 25,000 项、路径累计 44 MiB 或 25 秒会停，可能出现未读完但没有下一页的情况。 | 保留资源保护。区分可翻页与扫描未完成，引导按子目录继续。 | [file-commit-gateway 260–268](../packages/runtime/file-commit-gateway.mjs#L260-L268) · [file-io-worker 11–12](../packages/runtime/file-io-worker.mjs#L11-L12)、[281–298](../packages/runtime/file-io-worker.mjs#L281-L298)、[309–313](../packages/runtime/file-io-worker.mjs#L309-L313)、[328–332](../packages/runtime/file-io-worker.mjs#L328-L332) |
| C11 文档解析 | 隔离进程并发 2，待处理最多 16 份且合计 64 MiB。单进程常驻内存 384 MiB，默认 15 秒，业务表 120 秒。普通压缩包 2,000 项，PPTX 2,064 项，单项 20 MiB、解压合计 64 MiB。 | 保留隔离、内存和解压保护。排队满与格式错误分别提示，避免用户重复上传。 | [doc-parser 1–11](../packages/core/contracts/doc-parser.mjs#L1-L11) · [doc-worker-host 29–49](../electron/doc-worker-host.mjs#L29-L49)、[89–91](../electron/doc-worker-host.mjs#L89-L91)、[120–128](../electron/doc-worker-host.mjs#L120-L128) · [document-reader 132–141](../packages/office/document-reader.js#L132-L141) |
| C12 办公文件生成 | 结构化请求中 Word/PDF 最多 1,000 段、每段 12,000 字符，PPTX 最多 500 页，Excel 单批更新 10 万格。文档工作进程生成 Office 文件限 20 MiB，另有格式约束。 | 保留格式边界。批次大小可由工具拆分，不要把生成限制套在读取或所有脚本上。 | [delivery-office 25–37](../packages/runtime/delivery-office.mjs#L25-L37) · [xlsx-policy 1–4](../packages/office/xlsx-policy.js#L1-L4) · [doc-worker-entry 153–178](../electron/doc-worker-entry.mjs#L153-L178) |
| C13 本机长任务 | 命令默认前台等 120 秒，调用可指定最多 600 秒。到时转后台并给任务编号。输出每路按 64 KiB 读，缓存最多 64 MiB，带编号任务完成后保留 30 分钟。 | 保留后台机制和状态查询，别把前台等待时间算成强制结束。 | [capability-command 16–17](../packages/runtime/capability-command.mjs#L16-L17)、[117–121](../packages/runtime/capability-command.mjs#L117-L121) · [command-jobs 9–10](../packages/runtime/command-jobs.mjs#L9-L10)、[85–91](../packages/runtime/command-jobs.mjs#L85-L91)、[184–202](../packages/runtime/command-jobs.mjs#L184-L202) · [capability-tools 82–89](../packages/runtime/capability-tools.mjs#L82-L89) |
| C14 网页和外部工具 | 网页搜索词最多 240 字符，默认 5 条、最多 10 条。网页读取限 12 秒、2 MiB，返回前 4 万字符。MCP 调用限 15 秒、单次响应 256 KiB，返回前 2 万字符。 | 保留流量和超时保护，长内容提供分段取回。外部写入结果未知先核实。 | [capability-web 7–9](../packages/runtime/capability-web.mjs#L7-L9)、[24](../packages/runtime/capability-web.mjs#L24)、[167–178](../packages/runtime/capability-web.mjs#L167-L178)、[273–278](../packages/runtime/capability-web.mjs#L273-L278) · [capability-mcp 52–53](../electron/capability-mcp.mjs#L52-L53)、[76–78](../electron/capability-mcp.mjs#L76-L78)、[89–99](../electron/capability-mcp.mjs#L89-L99) |
| C15 定时任务 | 任务内容 16,000 字符。默认错过至少 60 秒就跳过，前次未完也按策略跳过或合并补跑一次。任务历史留最近 20 条。仅当前可重试链可补跑失败成员。 | 错过策略可由界面和管家选择。保留防重，区分历史保留数与执行总次数。 | [SchedulesPanel 65–74](../apps/desktop/SchedulesPanel.jsx#L65-L74) · [scheduler-store 23–28](../packages/runtime/scheduler-store.mjs#L23-L28)、[56](../packages/runtime/scheduler-store.mjs#L56)、[76–85](../packages/runtime/scheduler-store.mjs#L76-L85)、[116–126](../packages/runtime/scheduler-store.mjs#L116-L126) · [scheduler-engine 153–159](../packages/runtime/scheduler-engine.mjs#L153-L159) · [setup-tools 35–48](../packages/runtime/setup-tools.mjs#L35-L48) |
| C16 历史业务应用 | 旧消息仍可进草案或填报。导入文件上限 200 MiB、100 万行、1,024 列，待映射表保留 15 分钟。局域网同时最多 20 个链接、有效 8 小时。 | 保留导入与授权的独立保护。看板每批 2,000 个编号可换批，站点漏发另见 A01。 | [App 130–135](../apps/desktop/App.jsx#L130-L135) · [business-import 11–32](../packages/runtime/business-import.mjs#L11-L32) · [business-table-worker 110–136](../packages/runtime/business-table-worker.mjs#L110-L136) · [business-apps 112–124](../packages/runtime/business-apps.mjs#L112-L124)、[246–248](../packages/runtime/business-apps.mjs#L246-L248)、[309–314](../packages/runtime/business-apps.mjs#L309-L314) · [BusinessApps 312–316](../apps/desktop/BusinessApps.jsx#L312-L316) |
| C17 跨设备邀请和同步 | 一次选择至多 12 名员工。邀请可选 1、2、5、10、20 台和 1 小时、1 天、7 天，后台最长 30 天。每批至多 32 条、条目合计 460,000 字节。 | 保留有效期和单批传输预算。员工选择、设备数和消息分页分开说明。 | [PartnerPanel 27–28](../apps/desktop/PartnerPanel.jsx#L27-L28)、[160–166](../apps/desktop/PartnerPanel.jsx#L160-L166) · [partner-routes 14–20](../electron/partner-routes.mjs#L14-L20)、[473–480](../electron/partner-routes.mjs#L473-L480) · [partner-project 118](../packages/p2p/partner-project.mjs#L118)、[144–157](../packages/p2p/partner-project.mjs#L144-L157) |
| C18 手机授权 | 一次仅连接电脑选定的一名本方员工私聊，配对期 3 分钟、连接期 8 小时。只能处理部分审批，操作对象无法完整显示或超过 600 字符时不能批准，只支持单次允许或拒绝。 | 保留单一会话和审批对象保护，明确提示需回电脑操作。 | [companion-protocol 5–7](../packages/runtime/companion-protocol.mjs#L5-L7) · [companion-access 11–22](../packages/runtime/companion-access.mjs#L11-L22)、[37–45](../packages/runtime/companion-access.mjs#L37-L45)、[112–117](../packages/runtime/companion-access.mjs#L112-L117) · [companion-routes 88](../electron/companion-routes.mjs#L88)、[114](../electron/companion-routes.mjs#L114) |
| C19 自动代审 | 仅符合条件的低风险操作进入。代审与执行模型相同、结果不合格或置信度低于 0.8 均不能自动通过。每次 60 秒，仅服务错误或超时再试一次。 | 模型可选，阈值固定。保留本人裁决，拒绝和不确定结果不自动重试。 | [capability-tools 243–256](../packages/runtime/capability-tools.mjs#L243-L256) · [operations 139–145](../packages/runtime/operations.mjs#L139-L145) · [operation-review 9–36](../packages/runtime/operation-review.mjs#L9-L36) |
| C20 员工与外部授权 | 本方默认工作区自动，员工权限和项目上限取更严者，项目可关代审。仅符合本人内部直派条件的完全访问可无沙箱。每项目最多 1 位 AI 协调员，改派时前任转执行人。伙伴逐项目核角色、文件、下载与受众。 | 界面和管家能设置本方权限。保留外部隔离、破坏性操作授权、密钥保护和 Electron 安全设置。 | [employee-permissions 4–20](../packages/shared/employee-permissions.js#L4-L20)、[29–44](../packages/shared/employee-permissions.js#L29-L44) · [permission-policy 7–32](../packages/runtime/permission-policy.mjs#L7-L32)、[45–67](../packages/runtime/permission-policy.mjs#L45-L67) · [workspace-store 609–618](../packages/runtime/workspace-store.mjs#L609-L618) · [Workbench 80–83](../apps/desktop/Workbench.jsx#L80-L83) · [setup-tools 20–28](../packages/runtime/setup-tools.mjs#L20-L28)、[69–71](../packages/runtime/setup-tools.mjs#L69-L71) · [electron/main.mjs 35](../electron/main.mjs#L35) · [ipc-router 40–47](../electron/ipc-router.mjs#L40-L47) |
| C21 配置与业务建议 | 手动记忆标题 120、正文 4,000 字符。复盘至少有 2 项不同的内部任务才可能建议重复流程。模型比较需至少两个模型各 3 项，耗时中位数相差至少 1.5 倍且较快一方修订率不高。 | 保留样本条件。这些阈值影响建议出现与否，不限制员工接单、修订或换模型。 | [KnowledgePanel 68–69](../apps/desktop/KnowledgePanel.jsx#L68-L69) · [knowledge-store 175–189](../packages/runtime/knowledge-store.mjs#L175-L189) · [retrospective 53–61](../packages/runtime/retrospective.mjs#L53-L61)、[87–101](../packages/runtime/retrospective.mjs#L87-L101) |

<a id="limits-outcomes"></a>

## 本轮 37 项处理结果

功能提交 `b245d6a`，贴图样式收尾 `3414b81`，长答接续修正 `e3c0f80`。编号沿用上方原始审查，表中测试使用虚构材料。金额和用量按服务实际回执记录。样本验证范围不等于支持的最大数据量。

### 已取消的六项

| 编号 | 删除了什么 | 如何验证 |
| --- | --- | --- |
| A03 | 去掉副手每轮只能派一次、一次只能问十题的限制。新材料和返工可再次送审。 | 同任务重复复核，核对不同材料和答复。 |
| A04 | 去掉副手两批读取、每批十次和整题五分钟硬停。副手仍只读，沿用原工作授权、模型窗口与并发调度。 | 单批 11 次、同题连续三批读资料。 |
| A06 | 长答有新增正文就自动续写，保留所需工具。空答、相同尾文和已完成的写入单独处理。 | 连续截断后拼接，混合工具的中间正文保留。空答后接续，重复追加只落盘一次，已通过定向独立复审。 |
| A08 | 组队确认结束后释放设置状态，确认和拒绝都可继续其他已获准操作。 | 同轮继续设置，首单不重发，失败不重复建员。 |
| B08 | 取消管家一次只能建六个岗位的限制。按实际名单复用或新建，保留多人项目名和既有授权。 | 一次确认七岗，核对项目成员。 |
| B19 | 取消置顶会话数、置顶群数、每群置顶数和快捷指令条数限制。 | 保存并回读 1,001 个会话、501 组各 21 条置顶与 21 条指令。 |

### 其余 31 项

| 编号 | 当前行为 | 验证或保留依据 |
| --- | --- | --- |
| A01 | 业务表发布与刷新遍历全部获权批次，按编号选取后续页也能命中。 | 第 2,001 单和 5,001 行刷新。未齐的分片不替换原版本。 |
| A02 | 站点先显示最新消息，向前翻旧记录。 | 客户端从 5,001 条起读，翻页后发送并刷新，第 5,002 条仍可见。 |
| A05 | 副手可得到原任务、末尾更正和完整答复。 | 验证超过 8,000 字的返回。放不下的资料按实际模型窗口处理。 |
| A07 | 取消按固定次数暂停工作，后台任务等待单独处理。原地重复时给员工提示。 | 同样操作 12 次、两项交替 6 轮后仍能继续。 |
| A09 | 聊天附件按位置续读，提取缓存过短可从获权原件继续。 | 71 万字文本跨页读尾。单页保留 50 万字符内存预算。 |
| A10 | 配对手机可把照片发给原私聊员工的看图模型。按可用传输空间调整 JPEG。 | 手机网页经本机中继发一张图，模型请求中对应一份图片。 |
| A11 | 自动代审接收与本次操作有关的完整任务和最后更正。 | 验证尾部条件不再因前 2,000 字截取而遗漏。 |
| A12 | 备份 v2 分块读写，保留旧版读取。 | 250,001 条、超过 64 MiB 的样本和 v1 导出的资料都能恢复。损坏备份不能导入。快照对象仍需内存。 |
| B01 | 消息、草稿、合并转发和附言去掉原有字符或条数硬限。 | 桌面粘贴 69,134 字符，刷新后全文一致，模型输入保留最后一行。转发仍查受众。 |
| B02 | 点名和全体按原名单处理，取消百人限制。 | 101 名目标通过发送和队列校验。缺少模型时说明具体员工，不漏投后假报成功。 |
| B03 | 待发取消单会话和全库条数限制。 | 同会话 101 条、合计 1,002 条。仍按原消息标识防止重发。 |
| B05 | 取消 8 张原图和原有 24 MiB 上限，不再把看图失败改成发识别文字。 | 实测 9 张。保留单条 30 个附件和原图合计 50 MiB、内部单收件人及看图服务绑定。 |
| B06 | 去掉题数、选项、长答和手机待处理项旧上限。手机向前翻页，长状态分帧。 | 13 题、每题 13 项、9 个待答和 51 万字状态。过大的单次提交保留输入并说明原因。 |
| B07 | 单独讨论取消材料条数、人数、问题字数、临时话题数和固定时长限制。 | 11 人共享调度，按真实窗口整理历史。保留隔离讨论不执行工具。 |
| B09 | 查阅资料后仍能在原授权内请副手和交付。 | 没有因网页内容自动取得新授权。敏感新动作继续走本人确认。 |
| B10 | 内部接手人可使用已经获准的公开查询。 | 不继承派出人的完全访问或未授权的外部账户。 |
| B11 | 外部服务按实际对象、动作和授权核对，不要求逐字复述原话或说出指定关键词。 | 写入仅创建草稿，不自动发送。 |
| B12 | 允许语义检索时按授权分批检索长文和旧知识。 | 选中第 258 号资料后半段。回传条数由上下文预算决定，保留轻量模式。 |
| B13 | 技能按 UTF-8 实际字节计量，分享超过单包容量时自动分包。 | 256 KiB 边界及多 1 字节。每包 512 KiB 内可独立导入，不切开单项。 |
| B14 | 生图排队、可取消，描述不限原 4,000 字，JPEG 和 WebP 参考图可转换。 | 生成请求保留图片格式、像素及网络资源保护，避免取消后自动重复计费。 |
| B15 | 字幕按顺序自动分批，长会议、笔记、纪要和派发不再按原总字数截断。 | 核对跨 5,000 段、25 万字及长纪要传递。 |
| B16 | 本地业务字段可带到站点，快照分批刷新，避免只存一部分。 | 50 个扩展字段、4,000 字单值回读。站点当前接受最多 100 列。 |
| B17 | 长文字按原授权续批，无法同步的消息说明序号和原因。 | 约 580 KB 的消息及后续 35 条。附件不自动对外共享。 |
| B18 | 站点附件按 4 MiB 分片，历史可向前翻，消息按实际请求字节校验。 | 201 个附件、旧客户端下载和缺片实验。分片中途撤权后不继续交付。 |
| C02 | 退役旧版手动接力轮数入口及执行限制。 | 原字段不再影响运行，原群成员与协作方式保留。 |
| C07 | 输入极限按模型实际可用窗口计算。 | 沿用 U-136 的整理设置。资料未能完整送入时可查。 |
| C10 | 目录可通过下一页偏移继续列出，遍历尚未完成时明确标记。 | 模拟目录第 25,001 项可见。保留遍历时间、路径内存和单页预算。 |
| C12 | 文档长段和幻灯片按实际格式容量生成，Excel 更新自动分批。 | Worker 回读 501 页演示文稿、1,001 段 Word 和 Excel 第 100,001 次更新。保留进程内存、超时和解压保护。 |
| C14 | 搜索允许长查询及更多结果，网页与外部服务长内容可按页取回。 | 保留网络超时和单次响应体积保护，写入不靠重新执行来读取回执。 |
| C15 | 取消定时提示词长度和只留 20 条历史的限制。 | 64,002 字符、22 条记录。沿用用户配置的错过策略和防止重复交付的规则。 |
| C17 | 跨设备取消固定员工数和设备数档位，支持最长 30 天的邀请。 | 一般按 32 条和传输预算续批。保留邀请有效期、身份和授权。 |

另外 15 项沿用现有产品决定。B04 由此前的带图引导修复覆盖。保留 C01、C03 至 C06、C08、C09、C11、C13、C16、C18 至 C21 的业务和资源边界。它们不会统一限制员工接力或复审轮次。


### <a id="u169-review"></a>2026-12-21 · U-169 复核

上表保留原审查时的行为。本轮修订以下七项，复测见[台账](./ISSUE-TRACKER.md#u169)。

| 编号 | 现行行为 |
| --- | --- |
| C01、C20 | 内部正式委派与复核使用接手人的生效权限，完全访问可运行本机程序。项目上限、外部和跨设备隔离、结果不明时的防重复写保护仍有效。 |
| C02 | 删除残留手动接力方法和已结束上下文缓存。旧库、备份可读，旧轮数无效。 |
| C03 | 设置与默认管家共用轻量模式，保留并发调度。 |
| C07 | 先保留工作说明与核心项目规则，再分配历史预算。核心指令超窗则报错。 |
| C19 | 同模型只提示。代审仍用独立上下文，高风险和低置信度转本人确认。 |
| C21 | 手动记忆正文取消 4,000 字符限制，标题及模型提议记忆的规则不变。 |
