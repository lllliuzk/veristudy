# VeriStudy

> **围绕「可验证依据 × 可验证掌握」双核架构构建的本地优先（Local-First）个人课程精学与认知记忆 Agent。**

[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev/)
[![Fastify](https://img.shields.io/badge/Fastify-5-000000?logo=fastify&logoColor=white)](https://fastify.dev/)
[![SQLite](https://img.shields.io/badge/SQLite-WAL%20%2B%20FTS5-003B57?logo=sqlite&logoColor=white)](https://www.sqlite.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

VeriStudy 是一款面向硬核课程精学、笔记沉淀与长期抗遗忘复习的本地全栈 AI 学习工作台（`127.0.0.1` 单进程运行，零外部数据库/容器依赖）。区别于常见的“调模型 API + 固定切块向量检索 + 聊天框”套壳方案，本项目从检索校验、教学防泄底、认知记忆调度到上下文缓存治理，完整自建了可评测、可审计的工程闭环。

---

## 解决的核心痛点

| 学习痛点 | 通用聊天助手的局限 | VeriStudy 的工程解法 |
|---|---|---|
| **课件幻觉与假引用** | 模型编造页码或混杂课件外知识，无法核实来源 | 混合检索 + 回合完整原文校验池 + **系统推导（非模型自报）段落级 Grounding** |
| **PPT 提纲缺失推导** | PPT 只有关键词和架构图，缺老师口述推导与图表语义 | 课堂实录**四态联合单调 DP 页码对齐** + 稀疏图表/公式页按需视觉增强 |
| **看懂解析 ≠ 真学会** | 有问必答直接泄底，缺乏引导式思考与掌握度校验 | **Coach 2.0 六阶段苏格拉底状态机** + Hidden Grounding + **Pedagogical Critic 防泄漏护栏** |
| **学完即忘、复习无据** | 黑盒向量记忆不可审计，“听过一遍”误算为掌握 | **四级证据分层防虚增** + 不可变审计事件链 + **FSRS-6 (`ts-fsrs`) 遗忘曲线调度** |
| **长会话失忆与高成本** | 动态检索块破坏 Prefix Cache，思考链拖慢首字延迟 | `ContextBuilder` **纯静态 System Prompt 物理分离** + 滑动窗口认知摘要 + 快慢思考分流 |

---

## 四大核心工程亮点

### 1. 多源时序对齐与段落级可验证混合 RAG
- **原子版本化摄入**：支持 PDF（保留每页页码与书签层级）、Markdown 与课堂语音转录稿；采用 `active_version` 原子切换，重建/失败期间旧索引仍可无损检索。
- **混合检索与跨语种增强**：CJK Bigram FTS5（索引与查询共用 `segmentForFts`）+ `Float32Array` 预计算范数向量检索 + RRF 融合 + 本地 Cross-Encoder 重排（`bge-reranker-v2-m3`）；支持中文提问自动补齐英文术语变体、全页标题骨架均匀抽样与多轮追问结构化回指。
- **多源互补对齐**：课堂实录支持 `none / single / multi / auto` 四态联合单调动态规划（DP）页码对齐（融合词项重叠与跨语种向量对比度，带低对齐率告警与防回退漂移）；PDF 稀疏图表/乱码公式页经 `@napi-rs/canvas` 按需触发云端视觉语义补全。
- **零冒充引用校验**：流式转发正文并剥离 `[[cite:chunkId|quote]]`，在回合完整原文校验池中执行归一化与保序匹配；由服务端按**段落**推导 `cited / uncited / structural`（默认 `allow-supplement` 标注未验证段落，支持切换 `strict` 拒答），伪造引用自动丢弃并计入评测指标。
- **W1 可验证文档摘要树**：按需异步构建两层章节摘要树，逐句经 `validateAnswer(strict)` 清洗，物理隔离不入校验池，只作导航与章节掌握度视图。

### 2. 有状态苏格拉底教练（Coach 2.0）与防泄漏护栏
- **六阶段教学状态机**：`diagnose → probe → hint → stretch → resolved / revealed`，首轮结合历史薄弱点靶向发问，支持单步追问与显式/自然语言逃生阀降权。
- **Hidden Grounding 防偷看**：引导阶段在服务端内部锚定课件依据，前端隐藏右侧检索依据面板；通关或触发逃生阀后才揭晓完整课件页码复盘。
- **Pedagogical Critic 审查闭环**：规则预检 + 轻量 `fastChat` Critic 核查草稿是否存在直接泄底、多问轰炸或敷衍夸奖，拦截后自动重写或安全兜底。

### 3. 四级证据防虚增、FSRS-6 间隔复习与动态学习计划
- **四级证据状态机**：严格区分 `exposure`（查阅/揭晓）、`self_claim`（手动自评）、`hinted_pass`（提示后通关）与 `verified_pass`（无提示独立通关）。仅无提示独立通关可晋升 `mastered`，全变更写入不可变 `mastery_events` 审计表。
- **FSRS-6 实时调度**：集成 MIT 许可 `ts-fsrs`，实时计算概念难度 $D$、稳定性 $S$ 与可提取性 $R(t)$，自动生成每日到期复习队列。
- **动态学习计划与跨课程总览**：支持课程级 AI 排期与规则降级、逾期自动顺延、FSRS 到期负荷联动压缩新学配额、节奏/休息日动态重排，以及跨课程「今日」学习总览（单向核销守住防虚增边界）。

### 4. 上下文工程、受保护笔记工作区与可版本化流程记忆
- **Prefix Cache 友好组装**：`ContextBuilder` 将 `systemPrompt` 物理固化为跨轮 100% 字节恒定的纯静态前缀，所有动态依据、学习快照、全局画像与教学流程分槽下沉至末条 `user` 前置块；滑动窗口外长对话异步压缩为结构化认知摘要防 Context Rot。
- **受保护笔记 Co-Writer**：隔离并锁定 Pi SDK 运行时（零改内核、默认禁用 `bash`/`powershell`），通过 `tool_call` 钩子拦截已有笔记覆写，强制生成 Unified Diff 提案 + SHA-256 乐观锁（`409` 防冲突）+ 可逆历史快照，支持编辑器划词 AI 协同精修与按文件精确同步入索引。
- **可版本化教学流程（Procedure）**：支持 Markdown 声明式教学流程、隔离历史快照、Diff 审批升版与一键可逆回滚，并受系统硬护栏绝对约束。

---

## 系统架构

```mermaid
flowchart TB
  subgraph Web["本地 Web 工作台 (React 19 + Vite · Warm Paper / Obsidian Ink 双主题)"]
    UI["无框三栏布局：课程资料与范围聚焦 │ 开放式书卷回答流 (KaTeX + 行内 [1] 角标) │ 依据 / 原文 PDF 高亮 / 笔记 Diff / 复习与计划"]
  end

  subgraph Server["应用与领域服务层 (Fastify + TypeScript Strict)"]
    CB["ContextBuilder\n静态 Prefix Cache + 预算精确裁剪"]
    RAG["混合检索与校验\nBM25 + Float32 Vector + RRF + Rerank\n回合校验池 + 段落级 Grounding"]
    ING["多源摄入队列\nPDF / Markdown / 实录 DP 对齐\n按页视觉增强 + W1 摘要树"]
    COACH["Coach 2.0 + Critic\n六阶段状态机 + 防泄漏重写"]
    MEM["认知记忆与计划\n四级证据 + FSRS-6 + 认知摘要\n全局画像 + 动态计划 + Procedure"]
    NOTES["受保护笔记工作区\n多根路径安全 + Unified Diff\n乐观锁 + 快照回滚"]
  end

  subgraph Runtime["沙箱化 Agent 运行时 (Pi SDK · 零改内核)"]
    PI["禁用 bash/powershell · 保留受护栏 read/write/edit\n自定义 Extension: course_search / read_page / tool_call 护栏"]
  end

  subgraph Providers["按角色独立配置模型层（密钥仅走环境变量）"]
    LLM["fastChat / smartChat / embedding (Ollama bge-m3) / rerank (bge-reranker-v2-m3) / vision (可选)"]
  end

  subgraph Storage["本地持久化层（零外部数据库依赖）"]
    DB["SQLite (better-sqlite3 WAL + FTS5 + Float32 BLOB, schema v15)"]
    FS["本地文件隔离存储 (courses / notes / snapshots / procedures / jsonl logs)"]
  end

  Web -->|REST + SSE| Server
  Server --> Runtime
  Runtime --> Providers
  Server --> Storage
```

---

## 评测体系与实测基准

项目内置零外网依赖的自动化回归门禁与真实语料只读评测脚本（`npm run eval`），所有检索、教学与记忆优化均以基线对比验证。

### 1. 真实课程检索演进消融实验（Track B，10 份课程 PDF / 48 题）

使用本地 Ollama `bge-m3` 与本地 `BAAI/bge-reranker-v2-m3`（fp16）实测：

| 检索配置 | Hit@5 | Recall@5 | MRR | Outline 章节覆盖 | Outline 页覆盖 | 平均延迟 |
|---|---:|---:|---:|---:|---:|---:|
| BM25 Only | 0.658 | 0.658 | 0.586 | 0.900 | — | ~1ms |
| Vector (`bge-m3`) | 0.921 | 0.921 | 0.842 | 0.900 | — | ~109ms |
| Hybrid (BM25 + Vector + RRF) | 0.921 | 0.921 | 0.868 | 0.900 | — | ~35ms |
| Hybrid + Cross-Encoder Rerank | 0.921 | 0.921 | 0.908 | 0.900 | — | ~210ms |
| **Hybrid + Rerank + 全页骨架 + 多轮追问补全** | **0.974** | **0.974** | **0.928** | **1.000** | **1.000** | ~210ms |

### 2. 离线自动化门禁（零外网依赖，可一键复现）

| 门禁套件 | 命令 | 关键实测结果 |
|---|---|---|
| **单测与集成测试** | `npm run test` | **58 个测试文件 / 673 条用例全部通过** |
| **端到端冒烟** | `npm run smoke` | 临时 SQLite + Mock 全链路 **6/6 通过**（~1.3s） |
| **检索与引用回归门禁** | `npm run eval -- --compare data/eval/results/baseline-hybrid.json --fail-on-regression` | 45 题合成夹具：`Hit@5=1.000`, `MRR=0.965`, `Outline=1.000`, `Citation=1.000`, `Fabricated=0.000` |
| **教练防答案泄漏门禁** | `npm run eval -- --coach-eval` | 24 题对照：`answerLeakageRate: 100.0% → 0.0%`、`singleQuestionRate: 30.0% → 100.0%`、`emptyPraiseRate: 83.3% → 0.0%`、多轮对练 `4/4` 通过 |
| **认知记忆与流程门禁** | `npm run eval -- --memory-eval` | 四级证据误晋升率 `0.0%`（0/20）；16 轮长会话早期误区保留率 `0.0% → 100.0%`；静态 `systemPrompt` 字节恒定、画像/流程隔离与 `409` 乐观锁全 PASS |

---

## 工作台交互与前端工程

- **双主题无框书卷工作台**：Warm Paper（日间暖纸）与 Obsidian Ink（夜间深墨）双主题均通过 WCAG AA ≥ 4.5:1 对比度校准；三栏支持拖拽调宽（保底中栏 ≥ 420px）与折叠持久化。
- **学术排版与主动看课闭环**：本地离线 `katex` 数学公式渲染（256 条 LRU 缓存）、正文行内 `[1]` 引用角标悬浮预览与一键跳页高亮；支持 PDF 划词追问、`问本页 / 考我本页`、W1 章节掌握度抽屉、剪贴板 `Ctrl+V` 贴图传题与题目 PDF 页码区间解析。
- **性能与无障碍治理**：SSE 流式 `requestAnimationFrame` 合帧渲染与会话竞态防护、PDF 文档 5 实例 LRU 内存回收、模态弹窗统一焦点锁定与 `Escape` 归还焦点、Vite 按需代码分割（`CommandPalette` / `TodayOverviewModal` / `MemoryStudioModal` / `pdfjs-dist` 独立懒加载分包，主入口 JS 仅 `264 kB` / gzip `77.8 kB`）。
- **高频快捷键**：`Ctrl/Cmd + B`（左栏）、`Ctrl/Cmd + \`（右栏）、`Ctrl/Cmd + K`（快速跳转）、`Ctrl/Cmd + J`（今日学习总览）、`Ctrl/Cmd + M`（记忆与教学流程）、`Ctrl/Cmd + S`（保存笔记）。

---

## 技术栈

- **运行时与语言**：Node.js >= 22.19（推荐 24 LTS）、TypeScript 5.9（`strict: true`）、Zod
- **服务端**：Fastify 5、`@fastify/multipart`、SSE、`better-sqlite3`（WAL + FTS5）、`pdfjs-dist`、`@napi-rs/canvas`、`ts-fsrs`（FSRS-6）、Pi SDK（`@earendil-works/pi-coding-agent`）
- **前端**：React 19、Vite 7、本地 `pdfjs-dist` Worker、本地离线 `katex`
- **质量与评测**：Vitest 3、ESLint 9、自建多维评测 CLI

---

## 目录结构

```text
veristudy/
  apps/
    server/                 # Fastify API、SSE 与领域服务
      src/
        chat/               # 意图路由、流式引用解析、追问补全、Coach 2.0 + Critic、证据与日志
        context/            # ContextBuilder（Prefix Cache 布局与预算裁剪）
        db/                 # SQLite WAL 连接、v1~v15 迁移、FTS5、Float32 VectorIndex 与仓储层
        eval/               # Track A/B 检索评测、--coach-eval、--memory-eval、摘要与对齐核验
        health/             # 零密钥多引擎连通与降级诊断
        ingest/             # PDF/Markdown/转录稿抽取、单调 DP 对齐、按页视觉增强、W1 摘要树
        library/            # 课程、文档上传/管理与题目解析
        llm/                # 多角色模型客户端适配与离线 Mock
        memory/             # 原子概念抽取、四级证据分层、FSRS-6 复习、认知摘要与全局画像
        notes/              # 受保护多根笔记工作区、Unified Diff 提案、乐观锁与快照回滚
        pi/                 # Pi SDK 隔离适配层（唯一 import Pi 的目录）
        plan/               # 动态学习计划排期与跨课程今日总览引擎
        procedures/         # 可版本化 Markdown 教学流程与 Diff 审批回滚
        retrieval/          # BM25 + Vector + RRF + Rerank + 全页骨架 + 段落 Grounding 校验
        routes/             # HTTP / SSE 路由层
        smoke/              # 端到端临时库冒烟测试
    web/                    # React 19 + Vite 双主题工作台前端
  packages/
    shared/                 # 共享 TypeScript 契约、Zod Schema、精确 Token 裁剪与引用归一化
  config/
    config.example.json     # 完整运行配置模板
    dev.local.example.json  # 本机 Node 24 与本地 rerank 启动配置模板
  data/eval/                # Track A 合成评测集、教练评测集与脱敏基线
  fixtures/                 # 合成测试夹具（无真实版权课件）
  scripts/                  # Node 24 自动引导脚本（dev / build / test / eval / smoke）
  docs/                     # 系统架构、核心 ADR 与视觉设计规范
```

---

## 快速开始

### 环境要求
- Node.js **>= 22.19**（推荐 **24 LTS**；若系统 PATH 默认旧版 Node，可在 `config/dev.local.json` 中指定 `nodeDir`，脚本会自动切换）
- 任一 OpenAI 兼容 Chat API Key（如 DeepSeek）；向量检索推荐本地 [Ollama](https://ollama.com/) 运行 `bge-m3`（未配置时自动降级为 BM25）

### 安装与启动

```bash
# 1. 安装依赖
npm install

# 2. 初始化本地配置（均已 gitignore，绝不入库）
cp config/config.example.json config/config.json
cp .env.example .env
# 编辑 .env，填入 DEEPSEEK_API_KEY 等环境变量

# 3. 启动开发环境（后端 http://127.0.0.1:3000，前端 http://127.0.0.1:5173）
npm run dev
# 如未部署本地 rerank 服务，可跳过检测：
npm run dev -- --no-rerank
```

### 常用命令

| 命令 | 说明 |
|---|---|
| `npm run dev` | 加载 `.env`、自动切换 Node 24 并并行启动前后端 |
| `npm run build` | 依次构建 `shared` → `server` → `web` 生产产物 |
| `npm run typecheck` | 三工作区 TypeScript 严格类型检查 |
| `npm run lint` | ESLint 静态检查 |
| `npm run test` | 运行全量 673 条 Vitest 单测与集成测试 |
| `npm run smoke` | 运行临时 SQLite 端到端冒烟验证（6/6 链路） |
| `npm run eval -- --compare data/eval/results/baseline-hybrid.json --fail-on-regression` | 运行 Track A 45 题检索与引用回归门禁 |
| `npm run eval -- --coach-eval` | 运行 24 题苏格拉底教练防答案泄漏对照评测 |
| `npm run eval -- --memory-eval` | 运行四级证据防虚增、长会话抗遗忘与流程护栏门禁 |

---

## 深入文档

- [**系统架构与技术规格（ARCHITECTURE.md）**](docs/ARCHITECTURE.md)：核心模块边界、混合检索与对齐算法、状态机设计、SQLite `v15` 数据模型与 REST/SSE 协议。
- [**核心架构决策记录（ADR.md）**](docs/ADR.md)：14 项关键技术选型的背景、取舍与工程约束。
- [**视觉与无障碍设计规范（DESIGN-SYSTEM.md）**](docs/DESIGN-SYSTEM.md)：Warm Editorial 双主题 WCAG AA 色彩系统、排版、三栏交互与无障碍标准。

## License

本项目采用 [MIT License](LICENSE) 开源许可。
