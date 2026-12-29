import type { Procedure } from "@study-agent/shared";

/**
 * 首次启动幂等初始化的 3 套内置 v1 教学流程种子（ADR-030）。
 * 均允许用户后续编辑、禁用、AI 演进或回滚。
 */
export const BUILTIN_PROCEDURES: readonly Procedure[] = [
  {
    id: "teaching.course_default",
    title: "课程深度精讲",
    version: 1,
    scope: "course",
    modes: ["chat"],
    enabled: true,
    trigger: "讲解概念、梳理原理",
    steps: [
      "先用 2-3 句直觉或类比建立整体画面",
      "结合课件原文给出严格定义/公式推导并附引用",
      "举 1 个具体正例或常见反例",
      "结尾给 1 道轻量自查问题检验理解",
    ],
    successCriteria: [
      "课件事实均带可校验引用",
      "结尾包含 1 道聚焦自查问题",
    ],
    body: "保持清晰分段与公式排版，避免无结构长段堆砌。",
  },
  {
    id: "teaching.exam_cram",
    title: "考前速通冲刺",
    version: 1,
    scope: "course",
    modes: ["chat"],
    enabled: true,
    trigger: "考前复习、快速梳理本章重点与易错点",
    steps: [
      "先列本节高频考点清单（不超过 5 条）",
      "用 Markdown 表格对比易混概念的核心差异",
      "点出 2-3 个考试常见丢分坑与记忆锚点",
      "结尾出 1 道考场风格的速测题",
    ],
    successCriteria: [
      "包含易混概念对比表",
      "标注高频丢分坑",
      "结尾包含 1 道速测题",
    ],
    body: "表达紧凑直接，优先覆盖定义辨析、边界条件与解题套路。",
  },
  {
    id: "teaching.concept_deep_dive",
    title: "概念深度追问",
    version: 1,
    scope: "course",
    modes: ["chat", "coach"],
    enabled: true,
    trigger: "深入理解核心原理、机制对比与苏格拉底教练抽查",
    steps: [
      "先明确核心结论与成立前提条件",
      "拆解底层机制、公式推导与设计权衡（为何采用该方案）",
      "给出 1 个典型正例或边界反例检验适用范围",
      "围绕 1 个易混边界条件提出递进追问",
    ],
    successCriteria: [
      "体现底层机制、前提条件与边界权衡",
      "在 Coach 隐藏阶段严守单问与防答案泄漏底线",
    ],
    body: "若处于 Coach 隐藏引导阶段，仅按上述维度单步追问，切勿提前透露完整答案。",
  },
];
