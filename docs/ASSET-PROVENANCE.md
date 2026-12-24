# 资产来源与版权核验

2026-12-23 更新项目授权和资源范围。以下历史快照核验于 2026-12-08，来源基线为 `DS Company@99b3d84`，提交标题 `feat(m2-c2): add curated MCP catalog, zero-dep IM bridge, and settings UI polish`，已只读核实该提交存在。

本次 M0-A 根据新契约独立实现，**没有复制该来源仓库的代码或图片**。来源提交存在不等于版权已经核验；不把“自有”假设写成已完成的权属结论。后续确需迁移时，应在对应行记录源路径、目标路径、源对象哈希、作者/授权证据及保留声明。

## A / B / C 分类

| 分类 | 范围 | 处理条件 |
| --- | --- | --- |
| A | 权属可证明的自有代码、原创品牌资产 | 核对贡献者权利或授权，才可按本项目许可证迁入 |
| B | 第三方开源代码、依赖、字体与素材 | 保留原始许可、版权及必要通知，逐项检查与再分发方式是否相容 |
| C | 权属不明、禁止再分发、私密配置及他人品牌资产 | 不迁入，替换或补齐许可后重新分类 |

## 迁移与新增资产表

| 来源 / 资产 | 目标 | 分类 | 本次状态 | 权属核验与证据 |
| --- | --- | --- | --- | --- |
| DS Company@99b3d84 自有协作代码候选 | 本次无迁入 | A 候选 | 0 个文件复制 | 仅核实基线；逐文件作者与授权证据待后续迁移提供 |
| DS Company@99b3d84 第三方代码与素材 | 本次无迁入 | B 候选 | 0 个文件复制 | 不继承来源仓库的笼统许可证结论 |
| 来源仓库的私密配置、服务地址、旧品牌标识 | 不进入本仓库 | C | 未读取或迁入内容 | 不将服务配置、密钥或个人资料作为工程资产 |
| M0-A 契约、安全宿主、前端壳与测试 | `packages/core/contracts/`、`electron/`、`apps/desktop/`、`tests/` | A（本次新增） | 依据本次需求独立实现 | 项目署名 CrewLink Contributors，2026；法律权属以实际贡献协议为准 |
| CrewLink 几何联结 SVG | `apps/desktop/components/CrewLinkLogo.jsx` | A（本次新增） | 原创几何绘制，无第三方图标库 | 非旧品牌图形迁移 |
| React、Electron、Vite 及传递依赖 | `package.json`、`package-lock.json` | B | 当前工作区已存在依赖安装与锁文件 | 安装状态不代表许可证与分发义务已核验；完整许可证清单待补 |
| Pi：`@earendil-works/pi-ai@1.8.0`、`@earendil-works/pi-agent-core@1.8.0` | Pi 集成目标包名与版本 | B | 修正来源登记；本次 P2P Spike 不安装或改动 Pi 依赖 | 包名、目标版本登记不代表包内容与许可证已核验 |
| `hyperswarm@4.17.2` 及传递依赖 | `packages/p2p/spike-transport.mjs`、`package.json`、`package-lock.json` | B | 已核实安装包版本及精确版本声明 | 本地包元数据与 LICENSE 声明 MIT；完整传递依赖许可证与分发通知待核验 |
| Apache License 2.0 | [根许可证](../LICENSE)、[站点许可证](../server/LICENSE) | B（许可证文本） | 两份正文一致，附录采用项目署名 | [Apache 官方文本](https://www.apache.org/licenses/LICENSE-2.0.txt) |
| 内置技能改编 | `skills/` | B | 对应的版本、原始作者及许可见[第三方声明](../skills/THIRD-PARTY-NOTICES.txt) | 再分发时保留相关声明 |
| 7z-wasm 1.2.0 | 桌面端压缩包读取依赖 | B | LGPL-2.1 或更新版本，另含 unRAR 限制 | 见[压缩包依赖声明](../skills/THIRD-PARTY-NOTICES.txt)和依赖原文 |
| MiniLM、SenseVoice、声纹与语音活动检测资源 | 本地构建缓存 | B | 权重不进入源码仓库 | 打包前分别核对[向量模型](../scripts/fetch-bundled-embedding.mjs)和[语音文件清单](../packages/runtime/meeting-asr.mjs)的上游许可 |

## 源码与发行包核验

- [x] 桌面端和站点均声明 Apache-2.0。项目署名和使用范围见 [NOTICE](../NOTICE)。
- [x] 首页、关于页和贡献指南标明当前许可。项目许可不替代第三方条款。
- [x] 本次不复制来源仓库资产，品牌图形独立绘制。
- [x] 不写入任何实际密钥、个人服务域名或个人 IP；本机回环开发地址不属于个人服务地址。
- [x] `.env*`、依赖目录、构建产物与日志加入忽略列表。
- [ ] 后续每项源码迁移补齐作者/授权证据、源路径、目标路径和对象哈希。
- [ ] 安装后生成实际依赖清单，核验各包及传递依赖许可证、通知义务与分发资产。
- [ ] 发布前复核全部参与模块、商标、字体、文档样本及历史文件中的私密信息。

最初的独立实现说明只覆盖 M0-A 范围。历史迁移代码与发行包中的第三方材料仍须按下面的来源记录分别核实。

## 并行迁移模块的只读来源快照

以下是同一工作区其他模块在 M0-A 收尾时已出现的源码。M0-A 仅补充本表，没有编辑这些模块。按需求归入 **A 类自有代码迁移候选**；内容一致性仅证明与基线的关系，不证明作者权利或重新授权资格。改写文件的映射依据源/目标模块名称，尚待迁移负责人确认；未列出的入口、包清单和新辅助文件不能据此视为已核验。

| 基线源路径（DS Company@99b3d84） | CrewLink 目标路径 | 源 Git blob | 当前比对 |
| --- | --- | --- | --- |
| `packages/shared/group-replies.js` | `packages/shared/group-replies.js` | `aacfa27f8557fa2bcd7c99c8f5f601887b00f45c` | 与基线逐字节相同 |
| `packages/shared/mentions.js` | `packages/shared/mentions.js` | `3164cbb62d2536cc457ba7cefedc5f0f3c8417f3` | 内容已改写；来源映射待迁移负责人复核 |
| `packages/shared/message-quote.js` | `packages/shared/message-quote.js` | `ad2c258fe77d07484174ea79e1caf41740f339fe` | 内容已改写；来源映射待迁移负责人复核 |
| `packages/shared/secret-name.js` | `packages/shared/secret-name.js` | `2f622a86b618005b798a94607323bc0a5cc076aa` | 内容已改写；来源映射待迁移负责人复核 |
| `src/office/check.js` | `packages/office/check.js` | `527b3e9cae5f568bf9305064d68f31856e0f0b6d` | 与基线逐字节相同 |
| `packages/office/cli.js` | `packages/office/cli.js` | `3019d1b044705eb97bb7d7656b5f18eecf7d79fd` | 内容已改写；来源映射待迁移负责人复核 |
| `src/office/docx.js` | `packages/office/docx.js` | `0874d5c676bbb4ea32e04a9330b4e5eaa778b75c` | 与基线逐字节相同 |
| `src/office/package.js` | `packages/office/package.js` | `8c378299efcb4c8af90d07f39d8d80b036345a87` | 内容已改写；来源映射待迁移负责人复核 |
| `src/office/png.js` | `packages/office/png.js` | `965b7ebb07d6b7fa9afe684af0aa919143318c7a` | 内容已改写；来源映射待迁移负责人复核 |
| `src/office/pptx.js` | `packages/office/pptx.js` | `9afffa0fe597b69878cc07f8ed66373cc0c803c9` | 与基线逐字节相同 |
| `src/office/xlsx.js` | `packages/office/xlsx.js` | `d1d012fce9adbd6c8de1a37fb4b60e715c02bdc8` | 与基线逐字节相同 |
| `src/office/xml.js` | `packages/office/xml.js` | `ac087de634622364f6856b6d24d72a751039362a` | 与基线逐字节相同 |
| `src/office/zip.js` | `packages/office/zip.js` | `e22ab766dfc4f39d90e53c0d92501bc8a60b0f7f` | 内容已改写；来源映射待迁移负责人复核 |
| `packages/host/embedding-local.js` | `packages/memory/embedding-local.js` | `6d6a792cac02906cfae8434f9d6c094f92d7d466` | 内容已改写；来源映射待迁移负责人复核 |
| `packages/host/memory-expand.js` | `packages/memory/memory-expand.js` | `c379885f1c5a2eaf3872281cac4b9c97e338d5b6` | 与基线逐字节相同 |
| `packages/host/memory-format.js` | `packages/memory/memory-format.js` | `94026ed54f9464a102d95b112fe81d3fe3deec15` | 与基线逐字节相同 |
| `packages/host/memory-keys.js` | `packages/memory/memory-keys.js` | `21ea34b742343411bcb7a6d396f90c2adf4831e9` | 与基线逐字节相同 |
| `packages/host/memory-local-net.js` | `packages/memory/memory-local-net.js` | `193e7c047e9a3c60c68778c6cbbaaf4cca4a4101` | 与基线逐字节相同 |
| `packages/host/memory-model.js` | `packages/memory/memory-model-pure.js` | `8c7e5717faba254e783fa6785b2b60d5b6995e1b` | 内容已改写；来源映射待迁移负责人复核 |
| `packages/host/memory-order.js` | `packages/memory/memory-order-pure.js` | `fc2ef01404d8121d827ec307ce20e1f2e8af5513` | 内容已改写；来源映射待迁移负责人复核 |
| `packages/host/memory-slices.js` | `packages/memory/memory-slices-store.js` | `5ae11aa2b9afa8a4054001271cd3d61dbe7ded87` | 内容已改写；来源映射待迁移负责人复核 |
| `packages/host/recall.js` | `packages/memory/recall-pure.js` | `8ca87052fca2f2e52211059579b4cb25e4da8430` | 内容已改写；来源映射待迁移负责人复核 |
| `packages/host/im-feishu-pb.js` | `packages/integrations/im-feishu-pb.js` | `a9ef2bd086ac999dac084bf2f5895ec08645d894` | 与基线逐字节相同 |
| `packages/host/mcp-catalog.js` | `packages/integrations/mcp-catalog-pure.js` | `203b663290a880c14817242c47224502a69dc65a` | 内容已改写；来源映射待迁移负责人复核 |
| `packages/company/access.js` | `packages/company-core/access.js` | `519b4c8d87c1cc77e98a7f5e45171357ad8a61f0` | 与基线逐字节相同 |
| `packages/company/actors.js` | `packages/company-core/actors.js` | `e4654c8cd8a97d96c088a68296ad227bee2ec98c` | 内容已改写；来源映射待迁移负责人复核 |
| `packages/company/builtin-templates.js` | `packages/company-core/builtin-templates.js` | `9f2be64dab7961cc09f554c180a82c6ffa269ae2` | 与基线逐字节相同 |
| `packages/host/files.js` | `packages/company-core/files.js` | `8abc729db211683366240d5b6a8ed8cf769f1e80` | 内容已改写；来源映射待迁移负责人复核 |
| `packages/host/home-lock.js` | `packages/company-core/home-lock.js` | `358b68050e2113a0dbba00bc104c58deee6055e5` | 内容已改写；来源映射待迁移负责人复核 |
| `packages/company/invites.js` | `packages/company-core/invites.js` | `d7d29d975b6f7ba876b150322d484bd09a0259cd` | 与基线逐字节相同 |
| `packages/company/migrate.js` | `packages/company-core/migrate.js` | `4fbd97a09803a967976781b3c75db17b444742ef` | 与基线逐字节相同 |
| `packages/company/org.js` | `packages/company-core/org.js` | `439c996e695c5856dcf1ed53aca97f2a3b7d58db` | 与基线逐字节相同 |
| `packages/company/permissions.js` | `packages/company-core/permissions.js` | `bb26dbd5274b899d0202774bb3e9fd86f08719bc` | 与基线逐字节相同 |
| `packages/company/projects.js` | `packages/company-core/projects.js` | `03f74462af185526b97ceb77edcf82c73954a312` | 内容已改写；来源映射待迁移负责人复核 |
| `packages/company/store.js` | `packages/company-core/store.js` | `621cf6eb91d68be5b6039f2c25ac24da1da3d27d` | 内容已改写；来源映射待迁移负责人复核 |
| `packages/company/usage.js` | `packages/company-core/usage-pure.js` | `1c3b8c23ac4274425bfc5c9664bab960994d9f71` | 内容已改写；来源映射待迁移负责人复核 |
| `packages/company/validate.js` | `packages/company-core/validate.js` | `640339f0992b0056d840088f0ab5dc2ce1ce89e4` | 与基线逐字节相同 |

上述代码的贡献者权利、第三方片段与原许可通知仍需按 A/B/C 清单核验；不得仅凭路径对应直接覆盖原有版权。
