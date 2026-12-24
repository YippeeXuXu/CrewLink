---
name: 用户反馈与访谈归纳
description: 归纳用户研究证据。分开梳理原话、行为、影响和解释，保留冲突样本与来源。对每个建议追问哪条证据支持、什么会推翻。
source: https://github.com/anthropics/knowledge-work-plugins/blob/f25a35d97b8f776bae5361a19172c4d23b7694d6/product-management/skills/synthesize-research/SKILL.md
license: Apache-2.0
---

## 适用范围

归纳用户研究证据时使用。排除只写访谈问题、计算全量用户占比、总结竞争产品功能。
需要授权原始记录或去标识摘要。合并同一事件的重复工单，说明样本偏差，不据此推断总体占比。

## 做法与验收

1. 先写待决定的问题，再按用户类型、使用阶段、渠道和时间整理样本。将访谈、观察、问卷和工单拆为单条证据，保留脱敏来源编号、上下文、原话或实际行为。相同用户同一事件被多处转述只计一次。

2. 把证据按要完成的工作和阻碍聚类，先描述现象再写解释。分开记录主动提出、追问后赞同和真实操作。按受影响人数、严重程度和是否存在替代办法排序，列明可比较的样本分母。

3. 每个主题至少找一次反向查证。检查沉默样本、成功者和不同用户群。定性证据解释可能原因，独立行为记录核发生范围。两者冲突时先看时间窗、样本组成和指标定义，不强行平均。

4. 给出发现、证据编号、反例、置信限制和最小验证动作。建议要说清哪种新证据会使它失效，回查匿名引文能否对应原意，不暴露身份。

## 对照示例

受访者说“找不到导出”，录像却显示他点过按钮后因权限返回。先核权限说明能否被理解，再决定是否移动入口。

## 在项目中使用

仅在已授权且工具可用时，用 `search_project_files` 定位资料、`read_project_files` 核原文。明确要求修改项目文本时才用 `edit_project_file`，保留原始材料，回读核对改动。无工具时只根据现有材料作答。

中文改编自 [anthropics/knowledge-work-plugins 的原作](https://github.com/anthropics/knowledge-work-plugins/blob/f25a35d97b8f776bae5361a19172c4d23b7694d6/product-management/skills/synthesize-research/SKILL.md)（Apache-2.0）。保留判断方法，调整示例、验证与工具边界，原作不授予执行权限。
