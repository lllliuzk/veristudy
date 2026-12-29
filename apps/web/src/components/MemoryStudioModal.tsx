import { useCallback, useEffect, useRef, useState } from "react";

import type {
  ChatMode,
  Course,
  LearnerProfileItem,
  LearnerProfileProposal,
  ProcedureDetailResponse,
  ProcedureProposal,
  ProcedureRecord,
  ProcedureScope,
  ProfileCategory,
  ProfileOverviewResponse,
} from "@study-agent/shared";

import {
  ApiError,
  acceptProfileProposal,
  applyProcedureProposal,
  createProfileItem,
  deleteProcedure,
  deleteProfileItem,
  draftProcedure,
  evolveProcedure,
  fetchProcedureDetail,
  fetchProcedures,
  fetchProfileOverview,
  rejectProcedureProposal,
  rejectProfileProposal,
  rollbackProcedure,
  saveProcedure,
  updateCourse,
  updateProfileItem,
} from "../api/client";
import { RefreshCwIcon, SparklesIcon, TrashIcon, XIcon } from "./Icons";
export { filterSelectableProcedures } from "./procedure-utils";

export type MemoryStudioTab = "profile" | "procedures";

export const PROFILE_CATEGORY_LABELS: Record<ProfileCategory, string> = {
  background: "背景",
  goal: "长期目标",
  style: "讲解偏好",
  project: "在做项目",
  constraint: "时间约束",
};

export const PROFILE_CATEGORY_ORDER: readonly ProfileCategory[] = [
  "goal",
  "background",
  "style",
  "project",
  "constraint",
];

export function groupProfileItemsByCategory(
  items: readonly LearnerProfileItem[],
): Array<{ category: ProfileCategory; label: string; items: LearnerProfileItem[] }> {
  return PROFILE_CATEGORY_ORDER.map((category) => ({
    category,
    label: PROFILE_CATEGORY_LABELS[category],
    items: items.filter((item) => item.category === category && item.status === "active"),
  })).filter((group) => group.items.length > 0);
}

export interface MemoryStudioModalProps {
  open: boolean;
  onClose: () => void;
  course?: Course | null;
  onCourseUpdated?: (course: Course) => void;
  onProceduresChanged?: (procedures: ProcedureRecord[]) => void;
  onPendingCountChange?: (totalPending: number) => void;
  refreshNonce?: number;
  initialTab?: MemoryStudioTab;
  initialProfile?: ProfileOverviewResponse | null;
  initialProcedures?: ProcedureRecord[];
}

import { useDialogFocusTrap } from "./ui/ModalDialog";
import { UnifiedDiffView } from "./ui/UnifiedDiffView";

function describeError(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "操作失败，请稍后重试。";
}

export function MemoryStudioModal({
  open,
  onClose,
  course = null,
  onCourseUpdated,
  onProceduresChanged,
  onPendingCountChange,
  refreshNonce = 0,
  initialTab = "profile",
  initialProfile,
  initialProcedures,
}: MemoryStudioModalProps) {
  const hasInitial = initialProfile !== undefined || initialProcedures !== undefined;
  const [tab, setTab] = useState<MemoryStudioTab>(initialTab);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 全局画像状态
  const [profileItems, setProfileItems] = useState<LearnerProfileItem[]>(
    () => initialProfile?.items ?? [],
  );
  const [profileProposals, setProfileProposals] = useState<LearnerProfileProposal[]>(
    () => initialProfile?.proposals ?? [],
  );
  const [editingProposalText, setEditingProposalText] = useState<Record<string, string>>({});
  const [newCategory, setNewCategory] = useState<ProfileCategory>("goal");
  const [newKey, setNewKey] = useState("");
  const [newContent, setNewContent] = useState("");
  const [newPinned, setNewPinned] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  // 教学流程状态
  const [procedures, setProcedures] = useState<ProcedureRecord[]>(
    () => initialProcedures ?? [],
  );
  const [pendingProcProposalCount, setPendingProcProposalCount] = useState(0);
  const [selectedProcId, setSelectedProcId] = useState<string | null>(
    () => initialProcedures?.[0]?.id ?? null,
  );
  const [procDetail, setProcDetail] = useState<ProcedureDetailResponse | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editTrigger, setEditTrigger] = useState("");
  const [editStepsText, setEditStepsText] = useState("");
  const [editCriteriaText, setEditCriteriaText] = useState("");
  const [editBody, setEditBody] = useState("");
  const [editEnabled, setEditEnabled] = useState(true);
  const [editModes, setEditModes] = useState<ChatMode[]>(["chat"]);
  const [draftInstruction, setDraftInstruction] = useState("");
  const [draftScope, setDraftScope] = useState<ProcedureScope>("course");
  const [feedbackText, setFeedbackText] = useState("");

  const syncCount = useCallback(
    (profPending: number, procPending: number) => {
      onPendingCountChange?.(Math.max(0, profPending) + Math.max(0, procPending));
    },
    [onPendingCountChange],
  );

  const loadAll = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const [profRes, procRes] = await Promise.all([
          fetchProfileOverview(signal),
          fetchProcedures(signal),
        ]);
        if (signal?.aborted) return;
        setProfileItems(profRes.items);
        setProfileProposals(profRes.proposals);
        setProcedures(procRes.procedures);
        setPendingProcProposalCount(procRes.pendingProposalCount);
        onProceduresChanged?.(procRes.procedures);
        syncCount(profRes.pendingCount, procRes.pendingProposalCount);
        setSelectedProcId((prev) =>
          prev && procRes.procedures.some((p) => p.id === prev)
            ? prev
            : (procRes.procedures[0]?.id ?? null),
        );
      } catch (err) {
        if (!signal?.aborted) setError(describeError(err));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [onProceduresChanged, syncCount],
  );

  useEffect(() => {
    if (!open || hasInitial) return;
    const controller = new AbortController();
    void loadAll(controller.signal);
    return () => controller.abort();
  }, [open, hasInitial, refreshNonce, loadAll]);

  useEffect(() => {
    if (!open || !selectedProcId || hasInitial) return;
    const controller = new AbortController();
    fetchProcedureDetail(selectedProcId, course?.id, controller.signal)
      .then((detail) => {
        if (controller.signal.aborted) return;
        setProcDetail(detail);
        const proc = detail.procedure;
        setEditTitle(proc.title ?? proc.id);
        setEditTrigger(proc.trigger);
        setEditStepsText(proc.steps.join("\n"));
        setEditCriteriaText(proc.successCriteria.join("\n"));
        setEditBody(proc.body ?? "");
        setEditEnabled(proc.enabled !== false);
        setEditModes(proc.modes ? [...proc.modes] : ["chat"]);
      })
      .catch((err) => {
        if (!controller.signal.aborted) setError(describeError(err));
      });
    return () => controller.abort();
  }, [open, selectedProcId, course?.id, hasInitial]);

  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  useDialogFocusTrap(open, dialogRef, onClose);

  if (!open) return null;

  const pendingProfileProposals = profileProposals.filter((p) => p.status === "pending");
  const groupedActive = groupProfileItemsByCategory(profileItems);
  const archivedItems = profileItems.filter((item) => item.status === "archived");

  async function handleCreateProfileItem(event: React.FormEvent) {
    event.preventDefault();
    const content = newContent.trim();
    if (!content) {
      setError("请输入画像内容。");
      return;
    }
    setBusyId("new-profile");
    setError(null);
    setNotice(null);
    try {
      await createProfileItem({
        category: newCategory,
        ...(newKey.trim() ? { key: newKey.trim() } : {}),
        content,
        pinned: newPinned,
      });
      setNewKey("");
      setNewContent("");
      setNewPinned(false);
      setNotice("已新增跨课程全局画像。");
      await loadAll();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleAcceptProposal(proposal: LearnerProfileProposal) {
    setBusyId(proposal.id);
    setError(null);
    setNotice(null);
    try {
      const overrideContent = editingProposalText[proposal.id]?.trim();
      await acceptProfileProposal(
        proposal.id,
        overrideContent ? { content: overrideContent } : {},
      );
      setNotice("已采纳该画像建议并跨课程生效。");
      await loadAll();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleRejectProposal(proposal: LearnerProfileProposal) {
    setBusyId(proposal.id);
    setError(null);
    try {
      await rejectProfileProposal(proposal.id);
      await loadAll();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleTogglePin(item: LearnerProfileItem) {
    setBusyId(item.id);
    setError(null);
    try {
      await updateProfileItem(item.id, { pinned: !item.pinned });
      await loadAll();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleToggleArchive(item: LearnerProfileItem) {
    setBusyId(item.id);
    setError(null);
    try {
      await updateProfileItem(item.id, {
        status: item.status === "active" ? "archived" : "active",
      });
      await loadAll();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleDeleteProfileItem(item: LearnerProfileItem) {
    setBusyId(item.id);
    setError(null);
    try {
      await deleteProfileItem(item.id);
      await loadAll();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleSaveProcedure() {
    if (!selectedProcId) return;
    const steps = editStepsText
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    if (steps.length === 0) {
      setError("至少需要 1 条执行步骤。");
      return;
    }
    const successCriteria = editCriteriaText
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean);
    setBusyId("save-proc");
    setError(null);
    setNotice(null);
    try {
      const saved = await saveProcedure(selectedProcId, {
        title: editTitle.trim() || selectedProcId,
        trigger: editTrigger.trim(),
        steps,
        successCriteria,
        body: editBody,
        enabled: editEnabled,
        modes: editModes.length > 0 ? editModes : ["chat"],
        changeSummary: "在记忆与流程工作台手动编辑保存",
      });
      setNotice(`已保存 ${saved.id} 并升至 v${saved.version}（旧版已留快照）。`);
      await loadAll();
      const detail = await fetchProcedureDetail(saved.id, course?.id);
      setProcDetail(detail);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleDeleteProcedure(id: string) {
    setBusyId(`del-${id}`);
    setError(null);
    try {
      await deleteProcedure(id);
      setNotice(`已删除流程 ${id}（最终版本已留快照）。`);
      setProcDetail(null);
      setSelectedProcId(null);
      await loadAll();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleSetCourseDefault(procedureId: string | null) {
    if (!course) return;
    setBusyId("default-proc");
    setError(null);
    try {
      const updated = await updateCourse(course.id, { defaultProcedureId: procedureId });
      onCourseUpdated?.(updated);
      setNotice(
        procedureId
          ? `已将「${procedureId}」设为当前课程默认流程。`
          : "已清除当前课程默认流程。",
      );
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleDraftNewProcedure() {
    const instruction = draftInstruction.trim();
    if (!instruction) {
      setError("请先输入你想起草的流程要求。");
      return;
    }
    setBusyId("draft-proc");
    setError(null);
    setNotice(null);
    try {
      const proposal = await draftProcedure({
        instruction,
        scope: draftScope,
        modes: ["chat"],
      });
      setDraftInstruction("");
      setSelectedProcId(proposal.procedureId);
      setNotice(`已生成新流程草案 ${proposal.procedureId} 的 Diff 提案，请在下方审批。`);
      await loadAll();
      const detail = await fetchProcedureDetail(proposal.procedureId, course?.id).catch(
        () => null,
      );
      if (detail) {
        setProcDetail(detail);
      } else {
        setProcDetail({
          procedure: {
            id: proposal.procedureId,
            title: proposal.procedureId,
            version: 0,
            scope: draftScope,
            trigger: instruction,
            steps: ["等待审批新建"],
            successCriteria: [],
            contentHash: "",
            rawMarkdown: proposal.proposedRawMd,
            updatedAt: proposal.createdAt,
          },
          versions: [],
          pendingProposals: [proposal],
          frictionHint: null,
        });
      }
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleEvolveProcedure() {
    if (!selectedProcId) return;
    const feedback = feedbackText.trim();
    if (!feedback) {
      setError("请输入对当前流程的改进反馈。");
      return;
    }
    setBusyId("evolve-proc");
    setError(null);
    setNotice(null);
    try {
      await evolveProcedure(selectedProcId, {
        feedback,
        ...(course?.id ? { courseId: course.id } : {}),
      });
      setFeedbackText("");
      setNotice("已生成流程改进 Diff 提案，确认应用后才会升版。");
      await loadAll();
      const detail = await fetchProcedureDetail(selectedProcId, course?.id);
      setProcDetail(detail);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleApplyProcProposal(proposal: ProcedureProposal) {
    setBusyId(proposal.id);
    setError(null);
    setNotice(null);
    try {
      const result = await applyProcedureProposal(proposal.id);
      setNotice(`已批准应用 ${result.procedure.id} → v${result.procedure.version}。`);
      await loadAll();
      const detail = await fetchProcedureDetail(result.procedure.id, course?.id);
      setProcDetail(detail);
      setEditTitle(detail.procedure.title ?? detail.procedure.id);
      setEditTrigger(detail.procedure.trigger);
      setEditStepsText(detail.procedure.steps.join("\n"));
      setEditCriteriaText(detail.procedure.successCriteria.join("\n"));
      setEditBody(detail.procedure.body ?? "");
      setEditEnabled(detail.procedure.enabled !== false);
      setEditModes(detail.procedure.modes ? [...detail.procedure.modes] : ["chat"]);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleRejectProcProposal(proposal: ProcedureProposal) {
    setBusyId(proposal.id);
    setError(null);
    try {
      await rejectProcedureProposal(proposal.id);
      await loadAll();
      if (selectedProcId) {
        const detail = await fetchProcedureDetail(selectedProcId, course?.id).catch(() => null);
        if (detail) setProcDetail(detail);
      }
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleRollback(version: number) {
    if (!selectedProcId) return;
    setBusyId(`rollback-${version}`);
    setError(null);
    setNotice(null);
    try {
      const restored = await rollbackProcedure(selectedProcId, version);
      setNotice(`已从 v${version} 可逆回滚生成 v${restored.version}。`);
      await loadAll();
      const detail = await fetchProcedureDetail(selectedProcId, course?.id);
      setProcDetail(detail);
      setEditTitle(detail.procedure.title ?? detail.procedure.id);
      setEditTrigger(detail.procedure.trigger);
      setEditStepsText(detail.procedure.steps.join("\n"));
      setEditCriteriaText(detail.procedure.successCriteria.join("\n"));
      setEditBody(detail.procedure.body ?? "");
      setEditEnabled(detail.procedure.enabled !== false);
      setEditModes(detail.procedure.modes ? [...detail.procedure.modes] : ["chat"]);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusyId(null);
    }
  }

  function toggleMode(mode: ChatMode) {
    setEditModes((prev) =>
      prev.includes(mode) ? prev.filter((item) => item !== mode) : [...prev, mode],
    );
  }

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="记忆与流程工作台"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div ref={dialogRef} className="action-modal memory-studio-modal" tabIndex={-1}>
        <div className="action-modal-head">
          <div className="memory-studio-title-group">
            <SparklesIcon size={15} />
            <h3>记忆与教学流程</h3>
          </div>
          <div className="memory-studio-head-actions">
            <button
              type="button"
              className="icon-button"
              aria-label="刷新记忆与流程"
              disabled={loading}
              onClick={() => void loadAll()}
            >
              <RefreshCwIcon size={13} />
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label="关闭记忆与流程弹窗"
              onClick={onClose}
            >
              <XIcon size={14} />
            </button>
          </div>
        </div>

        <div className="memory-studio-tabs" role="tablist" aria-label="记忆与流程标签">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "profile"}
            className={`memory-studio-tab${tab === "profile" ? " active" : ""}`}
            onClick={() => setTab("profile")}
          >
            <span>全局画像</span>
            {pendingProfileProposals.length > 0 && (
              <span className="count-badge">{pendingProfileProposals.length}</span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "procedures"}
            className={`memory-studio-tab${tab === "procedures" ? " active" : ""}`}
            onClick={() => setTab("procedures")}
          >
            <span>教学流程</span>
            {pendingProcProposalCount > 0 && (
              <span className="count-badge">{pendingProcProposalCount}</span>
            )}
          </button>
        </div>

        {error && (
          <div className="memory-studio-banner memory-studio-error" role="alert">
            <span>{error}</span>
          </div>
        )}
        {notice && (
          <div className="memory-studio-banner memory-studio-notice" role="status">
            <span>{notice}</span>
          </div>
        )}

        <div className="memory-studio-body">
          {tab === "profile" ? (
            <div className="memory-profile-view">
              <p className="memory-studio-hint">
                跨课程生效的个人背景、目标、偏好与时间约束（不参与引用校验，不影响知识点 FSRS 状态）。后台自动提取的内容一律先进入待确认建议。
              </p>

              {pendingProfileProposals.length > 0 && (
                <section className="memory-section" aria-label="待确认画像建议">
                  <h4 className="memory-section-title">
                    待确认建议（{pendingProfileProposals.length}）
                  </h4>
                  <div className="memory-proposal-list">
                    {pendingProfileProposals.map((proposal) => {
                      const draftVal =
                        editingProposalText[proposal.id] ?? proposal.proposedContent;
                      return (
                        <div key={proposal.id} className="memory-proposal-card">
                          <div className="memory-proposal-meta">
                            <span className="memory-chip">
                              {PROFILE_CATEGORY_LABELS[proposal.category]}
                            </span>
                            <span className="memory-muted">
                              {proposal.action === "archive"
                                ? "建议归档"
                                : proposal.action === "update"
                                  ? "建议更新"
                                  : "建议新增"}{" "}
                              · 置信度 {Math.round(proposal.confidence * 100)}%
                            </span>
                          </div>
                          {proposal.evidenceQuote && (
                            <p className="memory-evidence-quote">
                              原话：{proposal.evidenceQuote}
                            </p>
                          )}
                          {proposal.action !== "archive" && (
                            <input
                              type="text"
                              className="memory-input"
                              aria-label="编辑建议画像内容"
                              value={draftVal}
                              onChange={(event) =>
                                setEditingProposalText((prev) => ({
                                  ...prev,
                                  [proposal.id]: event.target.value,
                                }))
                              }
                            />
                          )}
                          <div className="memory-card-actions">
                            <button
                              type="button"
                              className="primary-button memory-sm-btn"
                              disabled={busyId === proposal.id}
                              onClick={() => void handleAcceptProposal(proposal)}
                            >
                              采纳
                            </button>
                            <button
                              type="button"
                              className="secondary-button memory-sm-btn"
                              disabled={busyId === proposal.id}
                              onClick={() => void handleRejectProposal(proposal)}
                            >
                              忽略
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </section>
              )}

              <section className="memory-section" aria-label="手动添加全局画像">
                <h4 className="memory-section-title">新增画像条目</h4>
                <form className="memory-add-form" onSubmit={(e) => void handleCreateProfileItem(e)}>
                  <select
                    className="memory-select"
                    aria-label="画像维度"
                    value={newCategory}
                    onChange={(event) =>
                      setNewCategory(event.target.value as ProfileCategory)
                    }
                  >
                    {PROFILE_CATEGORY_ORDER.map((cat) => (
                      <option key={cat} value={cat}>
                        {PROFILE_CATEGORY_LABELS[cat]}
                      </option>
                    ))}
                  </select>
                  <input
                    type="text"
                    className="memory-input"
                    placeholder="简短内容（如：先讲直觉再推公式，示例偏 Java）"
                    value={newContent}
                    onChange={(event) => setNewContent(event.target.value)}
                  />
                  <label className="memory-check">
                    <input
                      type="checkbox"
                      checked={newPinned}
                      onChange={(event) => setNewPinned(event.target.checked)}
                    />
                    <span>置顶</span>
                  </label>
                  <button
                    type="submit"
                    className="primary-button memory-sm-btn"
                    disabled={busyId === "new-profile"}
                  >
                    添加
                  </button>
                </form>
              </section>

              <section className="memory-section" aria-label="已生效全局画像">
                <h4 className="memory-section-title">
                  已生效画像（{profileItems.filter((i) => i.status === "active").length}）
                </h4>
                {groupedActive.length === 0 ? (
                  <p className="memory-empty">还没有已生效的跨课程画像条目。</p>
                ) : (
                  <div className="memory-groups">
                    {groupedActive.map((group) => (
                      <div key={group.category} className="memory-group">
                        <div className="memory-group-label">{group.label}</div>
                        <ul className="memory-item-list">
                          {group.items.map((item) => (
                            <li key={item.id} className="memory-item-row">
                              <div className="memory-item-main">
                                <span className="memory-item-text">
                                  {item.pinned ? "★ " : ""}
                                  {item.content}
                                </span>
                                <span className="memory-muted">
                                  {item.source === "manual" ? "手动录入" : "提取已确认"}
                                </span>
                              </div>
                              <div className="memory-item-actions">
                                <button
                                  type="button"
                                  className="text-button"
                                  disabled={busyId === item.id}
                                  onClick={() => void handleTogglePin(item)}
                                >
                                  {item.pinned ? "取消置顶" : "置顶"}
                                </button>
                                <button
                                  type="button"
                                  className="text-button"
                                  disabled={busyId === item.id}
                                  onClick={() => void handleToggleArchive(item)}
                                >
                                  归档
                                </button>
                                <button
                                  type="button"
                                  className="icon-button"
                                  aria-label={`删除画像 ${item.content}`}
                                  disabled={busyId === item.id}
                                  onClick={() => void handleDeleteProfileItem(item)}
                                >
                                  <TrashIcon size={12} />
                                </button>
                              </div>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </div>
                )}

                {archivedItems.length > 0 && (
                  <details className="memory-archived-details">
                    <summary>已归档（{archivedItems.length}）</summary>
                    <ul className="memory-item-list">
                      {archivedItems.map((item) => (
                        <li key={item.id} className="memory-item-row">
                          <span className="memory-muted">
                            [{PROFILE_CATEGORY_LABELS[item.category]}] {item.content}
                          </span>
                          <div className="memory-item-actions">
                            <button
                              type="button"
                              className="text-button"
                              onClick={() => void handleToggleArchive(item)}
                            >
                              恢复
                            </button>
                            <button
                              type="button"
                              className="icon-button"
                              aria-label={`删除已归档画像 ${item.content}`}
                              onClick={() => void handleDeleteProfileItem(item)}
                            >
                              <TrashIcon size={12} />
                            </button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </section>
            </div>
          ) : (
            <div className="memory-procedures-layout">
              <aside className="proc-sidebar">
                <div className="proc-list">
                  {procedures.map((proc) => {
                    const isDefault = course?.defaultProcedureId === proc.id;
                    return (
                      <button
                        key={proc.id}
                        type="button"
                        className={`proc-list-item${selectedProcId === proc.id ? " active" : ""}`}
                        onClick={() => setSelectedProcId(proc.id)}
                      >
                        <div className="proc-item-top">
                          <span className="proc-item-title">{proc.title ?? proc.id}</span>
                          <span className="proc-ver-tag">v{proc.version}</span>
                        </div>
                        <div className="proc-item-meta">
                          <span>{proc.scope}</span>
                          {isDefault && <span className="proc-default-tag">本课默认</span>}
                          {proc.enabled === false && <span className="memory-muted">已停用</span>}
                        </div>
                      </button>
                    );
                  })}
                </div>

                <div className="proc-draft-box">
                  <div className="memory-group-label">AI 起草新流程</div>
                  <select
                    className="memory-select"
                    aria-label="新流程作用域"
                    value={draftScope}
                    onChange={(event) => setDraftScope(event.target.value as ProcedureScope)}
                  >
                    <option value="course">课程学习（course）</option>
                    <option value="global">通用（global）</option>
                  </select>
                  <textarea
                    className="memory-textarea"
                    rows={2}
                    placeholder="描述你想要的学习节奏，如：算法题先讲思路画小例再问状态转移"
                    value={draftInstruction}
                    onChange={(event) => setDraftInstruction(event.target.value)}
                  />
                  <button
                    type="button"
                    className="secondary-button memory-sm-btn"
                    disabled={busyId === "draft-proc"}
                    onClick={() => void handleDraftNewProcedure()}
                  >
                    生成 Diff 提案
                  </button>
                </div>
              </aside>

              <section className="proc-editor">
                {procDetail ? (
                  <>
                    <div className="proc-editor-head">
                      <div>
                        <h4>
                          {procDetail.procedure.title ?? procDetail.procedure.id}{" "}
                          <span className="proc-ver-tag">v{procDetail.procedure.version}</span>
                        </h4>
                        <span className="memory-muted">{procDetail.procedure.id}</span>
                      </div>
                      <div className="memory-item-actions">
                        {course && (
                          <button
                            type="button"
                            className="secondary-button memory-sm-btn"
                            disabled={busyId === "default-proc"}
                            onClick={() =>
                              void handleSetCourseDefault(
                                course.defaultProcedureId === procDetail.procedure.id
                                  ? null
                                  : procDetail.procedure.id,
                              )
                            }
                          >
                            {course.defaultProcedureId === procDetail.procedure.id
                              ? "取消本课默认"
                              : "设为本课默认"}
                          </button>
                        )}
                        <button
                          type="button"
                          className="icon-button"
                          aria-label={`删除流程 ${procDetail.procedure.id}`}
                          disabled={busyId === `del-${procDetail.procedure.id}`}
                          onClick={() => void handleDeleteProcedure(procDetail.procedure.id)}
                        >
                          <TrashIcon size={13} />
                        </button>
                      </div>
                    </div>

                    {procDetail.frictionHint && (
                      <div className="memory-studio-banner memory-studio-notice">
                        <span>{procDetail.frictionHint.message}</span>
                      </div>
                    )}

                    {procDetail.pendingProposals.length > 0 && (
                      <div className="memory-section">
                        <h5 className="memory-section-title">
                          待审批 Diff 提案（{procDetail.pendingProposals.length}）
                        </h5>
                        {procDetail.pendingProposals.map((proposal) => (
                          <div key={proposal.id} className="memory-proposal-card">
                            <p className="memory-muted">
                              {proposal.rationale || "流程变更提案"}（基于 v{proposal.baseVersion}）
                            </p>
                            <UnifiedDiffView
                              diffText={proposal.diffText}
                              className="proc-diff-view"
                              ariaLabel="流程变更 Diff 预览"
                            />
                            <div className="memory-card-actions">
                              <button
                                type="button"
                                className="primary-button memory-sm-btn"
                                disabled={busyId === proposal.id}
                                onClick={() => void handleApplyProcProposal(proposal)}
                              >
                                批准升版
                              </button>
                              <button
                                type="button"
                                className="secondary-button memory-sm-btn"
                                disabled={busyId === proposal.id}
                                onClick={() => void handleRejectProcProposal(proposal)}
                              >
                                拒绝
                              </button>
                            </div>
                          </div>
                        ))}
                      </div>
                    )}

                    <div className="proc-fields">
                      <label className="proc-field">
                        <span>标题</span>
                        <input
                          type="text"
                          className="memory-input"
                          value={editTitle}
                          onChange={(e) => setEditTitle(e.target.value)}
                        />
                      </label>
                      <label className="proc-field">
                        <span>触发场景说明</span>
                        <input
                          type="text"
                          className="memory-input"
                          value={editTrigger}
                          onChange={(e) => setEditTrigger(e.target.value)}
                        />
                      </label>
                      <div className="proc-field-row">
                        <label className="memory-check">
                          <input
                            type="checkbox"
                            checked={editEnabled}
                            onChange={(e) => setEditEnabled(e.target.checked)}
                          />
                          <span>启用</span>
                        </label>
                        <div className="proc-modes-row">
                          <span className="memory-muted">适用模式：</span>
                          {(["chat", "solve", "coach"] as const).map((m) => (
                            <label key={m} className="memory-check">
                              <input
                                type="checkbox"
                                checked={editModes.includes(m)}
                                onChange={() => toggleMode(m)}
                              />
                              <span>{m}</span>
                            </label>
                          ))}
                        </div>
                      </div>
                      <label className="proc-field">
                        <span>执行步骤（每行一步）</span>
                        <textarea
                          className="memory-textarea"
                          rows={4}
                          value={editStepsText}
                          onChange={(e) => setEditStepsText(e.target.value)}
                        />
                      </label>
                      <label className="proc-field">
                        <span>完成标准（每行一条）</span>
                        <textarea
                          className="memory-textarea"
                          rows={2}
                          value={editCriteriaText}
                          onChange={(e) => setEditCriteriaText(e.target.value)}
                        />
                      </label>
                      <label className="proc-field">
                        <span>补充细则（可选 Markdown）</span>
                        <textarea
                          className="memory-textarea"
                          rows={2}
                          value={editBody}
                          onChange={(e) => setEditBody(e.target.value)}
                        />
                      </label>
                      <div className="memory-card-actions">
                        <button
                          type="button"
                          className="primary-button memory-sm-btn"
                          disabled={busyId === "save-proc"}
                          onClick={() => void handleSaveProcedure()}
                        >
                          保存并升版
                        </button>
                      </div>
                    </div>

                    <div className="memory-section">
                      <h5 className="memory-section-title">按反馈演进流程</h5>
                      <div className="proc-evolve-row">
                        <input
                          type="text"
                          className="memory-input"
                          placeholder="例如：自查题改难一点，优先针对容易混淆的边界出题"
                          value={feedbackText}
                          onChange={(e) => setFeedbackText(e.target.value)}
                        />
                        <button
                          type="button"
                          className="secondary-button memory-sm-btn"
                          disabled={busyId === "evolve-proc"}
                          onClick={() => void handleEvolveProcedure()}
                        >
                          生成改进 Diff
                        </button>
                      </div>
                    </div>

                    {procDetail.versions.length > 0 && (
                      <div className="memory-section">
                        <h5 className="memory-section-title">历史版本与回滚</h5>
                        <ul className="memory-item-list">
                          {procDetail.versions.map((ver) => (
                            <li key={ver.id} className="memory-item-row">
                              <div className="memory-item-main">
                                <span className="memory-item-text">
                                  v{ver.version} · {ver.changeSummary || ver.source}
                                </span>
                                <span className="memory-muted">
                                  {ver.source} · {new Date(ver.createdAt).toLocaleString("zh-CN")}
                                </span>
                              </div>
                              {ver.version !== procDetail.procedure.version && (
                                <button
                                  type="button"
                                  className="text-button"
                                  disabled={busyId === `rollback-${ver.version}`}
                                  onClick={() => void handleRollback(ver.version)}
                                >
                                  回滚到此版
                                </button>
                              )}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </>
                ) : (
                  <p className="memory-empty">请选择左侧一个教学流程，或在左下角 AI 起草新流程。</p>
                )}
              </section>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
