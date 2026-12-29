# VeriStudy · 系统架构与技术规格

本文档说明 VeriStudy 的整体架构设计、核心模块边界、关键算法与存储契约。

---

## 1. 设计目标与边界

### 核心目标
1. **可验证依据（Verifiable Grounding）**：面向课程课件、课堂实录与个人 Markdown 笔记，构建可回溯到具体文档与页码的混合检索与引用校验链路。无据内容绝不冒充课件，由系统（而非模型自报）按段落标注“未验证”或执行 `strict` 拒答。
2. **可验证掌握（Verifiable Mastery）**：区分“看过讲解”与“独立掌握”，通过苏格拉底引导、四级证据分层与 FSRS-6 间隔复习算法建立可审计的个人认知模型。
3. **本地优先与安全可控**：单进程、单用户、零外部数据库/容器依赖；默认禁用终端执行工具，所有已有个人笔记覆写强制经过 Unified Diff 提案或可逆快照护栏。
4. **评测驱动演进**：检索质量、引用真实性、教学防泄漏、防虚增与长会话记忆保持均配套可复现自动化评测脚本。

### 明确边界
- 单用户本地 Web 应用（绑定 `127.0.0.1`），不引入多用户鉴权或多端云同步。
- 不依赖外网 CDN（`pdfjs-dist` Worker 与 `katex` 字体全量本地打包）。
- 底层 Agent 运行时（Pi SDK）零内核修改，全部能力通过公开 Extension / Tool / Hook 注入并隔离在 `apps/server/src/pi/`。

---

## 2. 模块边界与依赖分层

仓库采用 npm workspaces 三层结构：

- **`packages/shared`**：纯 TypeScript 类型定义、Zod 契约 Schema、精确 Token 估算与截断（`tokens.ts`）、引用归一化工具（`citation-normalize.ts`）。零 Node / React 运行时依赖。
- **`apps/server`**：Fastify 5 REST/SSE 服务与业务领域层：
  - `db/`：**唯一允许直接读写 SQLite 的目录**（WAL + FTS5 + `Float32Array` 内存向量索引 + `v1~v15` 迁移与仓储层）。
  - `ingest/`：文件解析（PDF 书签与页码提取、Markdown、课堂实录）、词界感知分块、四态单调 DP 页码对齐、稀疏图表页按需视觉增强、W1 摘要树与后台串行去重队列。
  - `retrieval/`：BM25（CJK Bigram）+ 向量 + RRF + 重排、全页标题骨架均匀裁剪、引用归一化校验与段落级 Grounding 推导。
  - `context/`：**唯一上下文组装入口**（`ContextBuilder`），负责 Prefix Cache 静态前缀布局、预算精确裁剪与注入防御。
  - `chat/`：三档意图路由（`direct / outline / retrieve`）、流式 `CitationStreamParser`、追问结构化回指与查询补全、Coach 2.0 六阶段状态机与 Pedagogical Critic。
  - `memory/`、`plan/`、`procedures/`：原子概念抽取、四级证据防虚增与 `ts-fsrs` 调度、滑动窗口认知摘要、全局长期画像提案、课程动态学习计划、可版本化 Markdown 教学流程。
  - `notes/`：多根路径安全校验（防穿越/符号链接逃逸/密钥文件扫描）、Unified Diff 提案、SHA-256 乐观锁与可逆快照回滚。
  - `llm/`：多角色模型统一适配层（`chat` / `fastChat` / `smartChat` / `embedding` / `rerank` / `vision`）与离线确定性 Mock。
  - `pi/`：**唯一允许 import Pi SDK 的适配目录**。
- **`apps/web`**：React 19 + Vite 7 前端，禁止导入服务端源码，全部 HTTP/SSE 访问收口于 `apps/web/src/api/`。

---

## 3. 多源摄入与原子版本索引

### 3.1 摄入状态机与原子切换
文档摄入在后台 `SerialKeyedQueue` 异步执行，绝不阻塞 HTTP 请求热路径：

```text
queued → parsing → chunking → embedding → indexing → ready / failed
```

- **原子版本隔离**：每次新建或重建索引先写入新版本号 `version = active_version + 1` 的切片与 FTS 记录，全部成功后单事务原子切换 `documents.active_version`。重建或失败期间，线上检索始终读取旧 `active_version`，服务不中断。
- **优雅降级**：Embedding 服务离线或超时时自动降级为 BM25-only 并记录文档级告警，不阻塞文档就绪。
- **中文分词一致性**：索引与查询共用 `segmentForFts`（CJK Bigram + 拉丁词元），保障 FTS5 召回精度。

### 3.2 课堂实录四态联合单调 DP 对齐
为解决 PPT 仅含提纲而缺失老师口述推导的问题，课堂转录稿支持 4 种对齐模式：
- `none`：独立实录检索；
- `single`：对齐到指定单份主课件；
- `multi`：跨多份指定主课件联合对齐；
- `auto`：自动对齐课程内全部 PDF 课件。

对齐算法将实录按时间窗切片后，结合词项重叠与本地跨语种向量对比度计算切片-页面相似度矩阵，通过**单调动态规划（Monotonic DP）**寻找最优页码路径，并对弱匹配段禁用回退、防止高水位漂移；对齐率低于阈值时自动发出错绑告警。

### 3.3 稀疏图表/公式页按需视觉增强
解析 PDF 时启发式识别文字极稀疏或公式乱码的页面，仅对命中页或用户手动指定页通过 `@napi-rs/canvas` 渲染为图像，交由可选云端 `vision` 模型生成语义说明并入对应页索引，前端引用跳转仍精确回到原 PDF 页码。

---

## 4. 混合检索、引用校验与段落级 Grounding

### 4.1 检索与意图路由
1. **意图分流**：
   - `direct`：纯寒暄或与课件无关指令，跳过检索；
   - `outline`：整章概览/总结类提问，走**全页标题骨架 + 均匀预算裁剪**，防止上下文截断偏向开头几页；
   - `retrieve`：常规专业提问，执行混合检索。
2. **混合召回与重排**：
   - 严格限定课程与可选 `documentIds` / `pageRange` 范围；
   - 并行执行 FTS5 BM25 与内存 `Float32Array` 余弦检索，经 RRF 融合后送本地 Cross-Encoder 重排；
   - 中文提问英文课件时按需触发跨语种双语术语扩展；多源并存时保证主课件 `slide` 保底配额并联动补拉同页依据。

### 4.2 流式引用解析与回合校验池
- 模型使用内联标记 `[[cite:chunkId|quote]]` 声明依据；服务端通过 `CitationStreamParser` 边流式输出正文边剥离标记并推送 `citation` SSE 事件。
- 生成结束后，服务端在**回合完整原文校验池**（包含初检命中块、追问沿用块及 `course_search` / `read_page` 工具返回块）中执行两级校验：
  1. `chunkId` 必须存在于当前回合校验池；
  2. `quote` 经标点空白归一化与保序匹配后必须在对应 chunk 原文中命中（支持相邻块校准）。
- 任何未通过校验的引用将被静默丢弃并计入 `rejectedCitations`，绝不展示给用户。

### 4.3 系统推导段落级 Grounding 与截断保护
- 依据状态完全由服务端按段落推导为 `cited`（有有效引用）、`uncited`（无有效引用）或 `structural`（标题/过渡句），绝不信任模型自报。
- **默认策略 `allow-supplement`**：若全篇无 `cited` 段落且非澄清反问，服务端在段首插入固定“课件中未找到相关内容”声明，`uncited` 段落由前端以温和左侧边线标注“未经课件核验”；切换 `strict` 模式时，无有效引用则替换为标准拒答文案。
- **输出截断保护**：`stopReason === "length"` 全链路透传为 `truncated: true`，保留已生成内容并提供一键「继续」续写，绝不因截断误判为“无依据”而拒答。

---

## 5. `ContextBuilder` 与 Prefix Cache 治理

所有系统提示、记忆摘要、检索依据与工具结果统一由 `ContextBuilder` 组装，物理结构严格分层以最大化 KV Prefix Cache 命中率：

```text
[System Message]  100% 跨轮字节恒定的纯静态指令（零时间戳、零动态检索块、零用户画像）
[History Slot 0]  固定前缀槽位：滑动窗口外异步压缩的 SessionCognitiveSummary（若有）
[History Window]  近期对话窗口（超长截断回复保底保留首尾续写窗口）
[Final User Msg]  动态前置块（按独立 token 预算精确截断）：
                    ├─ 当前课程 W1 章节脉络 / 活跃学习计划快照
                    ├─ 已确认全局学习者画像（≤ 320 tokens）
                    ├─ 当前生效教学流程 Procedure（≤ 360 tokens，带硬护栏声明）
                    ├─ 笔记工作区逻辑路径提示（零绝对路径）
                    └─ 本轮检索原文依据 / 精确页码原文 / 追问沿用依据
                  + 用户本轮原始提问
```

- **精确 Token 截断**：`packages/shared/src/tokens.ts` 使用单次遍历维护 `(cjk, other)` 计数，保证中英文混合与 LaTeX 公式截断精度与估算口径 100% 一致。
- **快慢模型分流**：常规问答与后台摘要/Critic 走低延迟 `fastChat`，深度解题与复杂推导走 `smartChat`，并按场景透传思考强度参数。

---

## 6. 苏格拉底教练（Coach 2.0）与认知记忆体系

### 6.1 Coach 六阶段状态机与 Pedagogical Critic
- 状态流转：`diagnose → probe → hint → stretch → resolved / revealed`。
- 引导阶段启用 **Hidden Grounding**：服务端在内部依据课件出题与判卷，但不向前端推送 `sources` 列表，防止直接剧透。
- 每轮草稿输出前经过 **规则预检 + `fastChat` Pedagogical Critic** 审查，拦截直接泄露完整答案、单轮多问轰炸或空洞夸奖，自动重写至合规或回退至安全模板。
- 用户触发显式逃生阀（“直接看解析”）或自然语言放弃时，状态转入 `revealed`，解锁课件引用复盘并将本轮证据降权为 `exposure`。

### 6.2 四级证据防虚增与 FSRS-6 复习调度
每个原子概念在 SQLite 中持久化其 FSRS 参数（$D, S, R$, reps, lapses, due）与掌握等级（`unseen / exposed / claimed / developing / mastered`）：

| 证据等级 | 触发来源 | FSRS 调度影响 | 最高可达掌握等级 |
|---|---|---|---|
| `exposure` | 查阅讲解、解题阅读、教练逃生阀揭晓 | 不推进复习间隔 | `exposed` |
| `self_claim` | 用户手动点击“自评已懂” | 不推进复习间隔 | `claimed` |
| `hinted_pass` | 教练模式下经提示后答对 | 轻量推进（Hard） | `developing` |
| `verified_pass` | 教练模式下无提示独立答对 | 正常推进（Good / Easy） | 达稳定间隔后晋升 `mastered` |

所有变化均追加写入不可变 `mastery_events` 审计表，关联具体会话与消息 ID，支持前端回溯完整证据时间线。

### 6.3 动态学习计划、全局画像与流程记忆
- **动态学习计划（`plan/`）**：结合课程大纲、截止日期、每日学习预算与休息日生成分日排期（AI 规划失败自动降级规则排期）；逾期任务自动顺延，FSRS 到期复习负荷过高时自动压缩新学任务并给出容量预警。手动勾选计划完成绝不伪造概念掌握度。
- **跨课程全局画像（`memory/`）**：按 5 维度（目标/背景/讲解偏好/项目/时间约束）经规则预筛后台抽取，全部自动识别结果必须先进入 `pending` 提案待用户确认才生效，杜绝题干假设句污染画像。
- **可版本化教学流程（`procedures/`）**：以 Markdown 文件作为真相源，历史版本存放在物理隔离快照目录，支持 AI 演进生成 Unified Diff 提案、确认升版与一键可逆回滚，且任何流程指令均不得覆盖系统引用校验与防泄漏硬护栏。

---

## 7. 受保护笔记工作区与安全边界

- **多根路径隔离**：支持默认受管目录 `data/notes/` 与只读/可写外部本地 Markdown 目录挂载（逻辑路径 `@mountId/relativePath`）。全部路径经过 `path-safety` 规范化与 `realpath` 检查，拦截 `..`、符号链接逃逸、隐藏目录及 `.env` / 私钥文件。
- **Diff 提案与快照护栏**：Pi 运行时禁用 `bash` / `powershell`；Agent 修改已有笔记时被 `tool_call` 钩子拦截并转为 `note_proposals` Unified Diff 提案。用户确认应用时校验原文件 `SHA-256` 哈希（外部改动返回 `409 Conflict`），覆写前自动落盘可逆快照至隔离快照目录。
- **精准同步入索引**：支持勾选单篇或目录按内容哈希幂等同步到指定课程索引，避免不同课程笔记相互污染。

---

## 8. 存储模型与接口概览

### SQLite 核心表（WAL 模式，`user_version = 15`）
- **课程与知识**：`courses`、`documents`（含 `active_version`、`alignment_mode`、`vision_pages_json`）、`chunks`、`chunks_fts`（FTS5）、`document_summaries`（W1 摘要树）、`questions`。
- **对话与教练**：`sessions`、`messages`（含 `citations_json`、`segments_json`、`stop_reason`、`coach_meta_json`）、`coach_states`。
- **认知记忆与计划**：`concepts`、`mastery_events`、`session_cognitive_summaries`、`study_plans`、`study_plan_tasks`、`learner_profile_items`、`learner_profile_proposals`、`procedure_versions`、`procedure_proposals`。
- **受保护笔记**：`note_snapshots`、`note_proposals`。
- **热路径复合索引（v15）**：为高频会话列表、消息拉取、按文档版本/页码切片扫描与实录对齐回查建立 5 组复合索引。

### 核心 HTTP / SSE 契约
- **课程与资料**：`GET/POST /api/courses`、`PATCH/DELETE /api/courses/:id`、`POST /api/courses/:id/documents`、`PATCH/DELETE /api/documents/:id`、`POST /api/documents/:id/reindex`、`POST /api/documents/:id/summarize`、`POST /api/chunks/lookup`。
- **流式问答（SSE）**：`POST /api/chat/stream`，依次流式推送 `status`、`tool_activity`、`sources`、`token`、`citation`、`coach_state`、`mastery_update`、`note_proposal`、`done`（权威正文 + 段落 grounding + 截断标志）、`error`。
- **笔记 / 复习 / 计划 / 画像 / 流程 / 诊断**：`/api/notes/*`、`/api/courses/:id/concepts*`、`/api/courses/:id/reviews/due`、`/api/courses/:id/plan*`、`/api/today`、`/api/profile*`、`/api/procedures*`、`/api/health/diagnostics`。
