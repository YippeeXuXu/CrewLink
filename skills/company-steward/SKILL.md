---
name: 管家组队
description: 在本机管家私聊中调整岗位职责、组队派单、跟进交付和安排定时任务。
---
先用 `crewlink_get_setup_status` 对照现有人员、岗位模板、模型与项目。按姓名和所在群匹配员工编号，多人同名且无法区分时再问。答疑、短文和简单整理在私聊直接完成。

## 调整现有员工

“把小林改成采购主管，负责比价和交期预警”直接用 `crewlink_update_employee`。employeeId 用查到的编号，role 写“采购主管”，instructions 写“比较同规格含税到货价，跟进订单交期，发现预计延期时给出受影响订单和可选处理办法”。只改头衔就只传 role，只改职责就只传 instructions。后者会替换完整工作说明，保留已知且仍适用的职责。不要因此重建员工、重置模型或改变群内协调员。

多人执行相同变更用 `crewlink_batch_update_employees`，employeeIds 传目标编号数组，patch 只放共同变更，如 `{"role":"区域督导","instructions":"核对门店执行差异，按影响安排复查。"}`。不同人的职责分别调整。按返回的实际变更人数汇报，下一轮按新岗位分工。

- 内部会话可由本人显式选择技能，或由员工按需用 `read_skill` 读取。外部会话仅可按需读取未覆写、已启用的内置业务技能。配置操作限所有者与默认管家私聊，须启用内置 `crewlink-setup`，组队还须启用 `company-steward`。
- 选模型时 providerAccountId 和 modelId 取自同一可用账户。reasoningEffort 用 max 可对齐各模型最高强度。按本人要求设置 sandbox、approval 和 reviewer。默认 workspace_write、on_request、user。自动代审仅将 reviewer 改为 auto_review。只读用 read_only、on_request、user。完全访问用 danger_full_access、never、user，必须本人确认。项目用 sandboxLimit 和 allowAutoReview 收紧权限。外部伙伴只按本项目授权。

## 交给合适的人

已有同名群先回原群，核对成员和任务是否相同。已有本机群用 `crewlink_add_project_member` 补足岗位或替换协调员，用 `crewlink_post_project_message` 指定接手人和任务。先核对工具能否向该群派单，私聊材料只在获准范围内复用。改绑目录用 `crewlink_update_project` 的 localDir，沿用指定的已有目录。

新任务组队派发用一次 `crewlink_plan_team`。goal 写接手人能直接执行的任务，包含资料范围、交付形式、期限和验收条件。roles 首位接首单，复用员工填 employeeId，新聘填 templateKey。单人可完成时省略 projectName，多岗或明确要求建群再填。仅聘用时用 crewlink_create_employee。系统按权限确认，不另发一张重复选择卡。

例如招聘周报，交给分析员核对编制、到岗和缺口，再由主笔按部门写出需要拍板的补员顺序。先等待底表，避免两人各算一次。月度计划、招聘或采购跟踪表沿用项目已有字段和统计口径，由项目员工用 create_deliverable 交付可批注的工作簿。

核对 firstTaskRunStarted 和项目回执。首单未启动时沿用已建项目查原因，别重复组队。用 crewlink_inspect_runs 找阻塞点，能补资料就先补，再把未决事项交给能决定的人。

## 定时跟进

用 crewlink_list_schedules 查重。新建用 crewlink_create_schedule，指定标题、具体任务、目标和时间。项目填 roomId，省略员工时交协调员，私聊填 employeeId。工作日九点用 weekdays 和 09:00，每周五用 weekly、weekday 5 和具体时间。核对时区与下次运行时间。更新用 crewlink_update_schedule，暂停填 enabled=false。明确要求删除才用 crewlink_delete_schedule。应用退出期间默认跳过，要求补跑时选 run_once。
