import { memo, useCallback, useEffect, useRef, useState } from "react";

import type {
  ChunkHit,
  NoteFileResponse,
  NoteMount,
  NoteRefineMode,
  NoteSnapshot,
  NoteSnapshotReason,
  NoteSyncResponse,
  NoteTreeNode,
} from "@study-agent/shared";

import {
  ApiError,
  applyNoteProposal,
  fetchNoteFile,
  fetchNoteMounts,
  fetchNoteSnapshots,
  fetchNoteTree,
  refineNoteSelection,
  rejectNoteProposal,
  rollbackNoteSnapshot,
  saveNoteFile,
  syncNotesToCourse,
} from "../api/client";
import { matchGlobalShortcut } from "../layout";
import type { UiNoteProposal } from "../types";
import { NoteProposalCard } from "./ChatPanel";
import { SparklesIcon, XIcon } from "./Icons";
import { MarkdownContent } from "./MarkdownContent";

export interface NoteSelectionState {
  start: number;
  end: number;
  text: string;
}

export const NOTE_REFINE_ACTIONS: readonly {
  mode: NoteRefineMode;
  label: string;
  title: string;
}[] = [
  {
    mode: "expand_from_course",
    label: "结合课件补全",
    title: "检索当前课程资料补全选中笔记片段，生成 Diff 提案确认",
  },
  {
    mode: "concise",
    label: "精简提炼",
    title: "精简选中笔记片段保留核心结论，生成 Diff 提案确认",
  },
  {
    mode: "fact_check",
    label: "核对纠错",
    title: "对照当前课程课件核对选中内容并修正偏差，生成 Diff 提案确认",
  },
];

/** 从编辑器选区坐标安全提取选中文本（少于 4 字符视为未选中，避免误弹浮条，ADR-027）。 */
export function extractEditorSelection(
  content: string,
  start: number,
  end: number,
): NoteSelectionState | null {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return null;
  const safeStart = Math.max(0, Math.min(content.length, Math.floor(start)));
  const safeEnd = Math.max(safeStart, Math.min(content.length, Math.floor(end)));
  const text = content.slice(safeStart, safeEnd);
  if (text.trim().length < 4) return null;
  return { start: safeStart, end: safeEnd, text };
}

export const SNAPSHOT_REASON_LABEL: Record<NoteSnapshotReason, string> = {
  agent_proposal: "Agent 提案应用前",
  agent_write: "Agent 写入前",
  manual_edit: "手动保存前",
  rollback: "回滚前备份",
};

const ALLOWED_NOTE_EXT = /\.(?:md|markdown|txt)$/iu;

/** 为当前课程生成推荐笔记相对子目录（例如 `courses/操作系统`，ADR-025 / I-34）。 */
export function suggestCourseNoteSubdir(courseName?: string | null): string | null {
  const raw = courseName?.normalize("NFKC").trim();
  if (!raw) return null;
  const cleaned = raw
    .replace(/[\\/:*?"<>|]/gu, "-")
    .replace(/\s+/gu, "-")
    .replace(/\.+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 48);
  if (!cleaned || cleaned.startsWith(".")) return null;
  return `courses/${cleaned}`;
}

/** 规范化并校验新建笔记的相对路径（自动补齐 .md 后缀，拦截越界与隐藏路径，P1-3.4）。 */
export function normalizeNewNotePath(raw: string): string | null {
  const cleaned = raw.trim().replace(/\\/gu, "/").replace(/^\/+/u, "").replace(/\/+$/u, "");
  if (!cleaned) return null;
  const segments = cleaned.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === ".." || seg.startsWith("."))) {
    return null;
  }
  const normalized = segments.join("/");
  return ALLOWED_NOTE_EXT.test(normalized) ? normalized : `${normalized}.md`;
}

/** 扁平收集目录树中的全部笔记相对路径。 */
export function collectTreeFilePaths(nodes: readonly NoteTreeNode[]): string[] {
  const paths: string[] = [];
  for (const node of nodes) {
    if (node.kind === "file") {
      paths.push(node.relativePath);
    } else if (node.children) {
      paths.push(...collectTreeFilePaths(node.children));
    }
  }
  return paths;
}

export interface SyncSelectionPlan {
  paths: string[];
  mode: "checked" | "active" | "course_dir" | "none";
  buttonLabel: string;
}

/**
 * 解析分课精细同步目标（ADR-025 / I-34）：
 * 1. 已勾选指定文件 → 仅同步所勾选的 `paths`；
 * 2. 未勾选但已打开笔记 → 仅同步当前打开的单篇笔记；
 * 3. 未勾选且未打开笔记，但当前课程子目录下存在笔记 → 仅同步本课子目录；
 * 4. 其余情况返回 `mode: "none"`，避免无提示全库混同步污染课程索引。
 */
export function resolveSyncSelectionPlan(params: {
  checkedPaths: readonly string[];
  activePath: string | null;
  courseSubdir: string | null;
  tree: readonly NoteTreeNode[];
}): SyncSelectionPlan {
  const allFiles = new Set(collectTreeFilePaths(params.tree));
  const validChecked = [...new Set(params.checkedPaths.filter((p) => allFiles.has(p)))];
  if (validChecked.length > 0) {
    return {
      paths: validChecked,
      mode: "checked",
      buttonLabel: `同步到当前索引（已选 ${validChecked.length} 篇）`,
    };
  }
  if (params.activePath && allFiles.has(params.activePath)) {
    return {
      paths: [params.activePath],
      mode: "active",
      buttonLabel: "同步到当前索引（当前笔记）",
    };
  }
  if (params.courseSubdir) {
    const prefix = `${params.courseSubdir}/`;
    const subdirFiles = [...allFiles].filter((p) => p.startsWith(prefix));
    if (subdirFiles.length > 0) {
      return {
        paths: subdirFiles,
        mode: "course_dir",
        buttonLabel: `同步到当前索引（本课目录 ${subdirFiles.length} 篇）`,
      };
    }
  }
  return {
    paths: [],
    mode: "none",
    buttonLabel: "同步到当前索引",
  };
}

/** 格式化「同步到当前索引」完成后的统计文案。 */
export function formatSyncSummary(result: NoteSyncResponse): string {
  return `同步完成：新增 ${result.created} 篇，更新 ${result.reindexed} 篇，未变更 ${result.unchanged} 篇。`;
}

/** 统计目录树中的笔记文件总数。 */
export function countTreeFiles(nodes: readonly NoteTreeNode[]): number {
  return collectTreeFilePaths(nodes).length;
}

function formatSnapshotTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function describeError(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error) return error.message;
  return "操作失败，请稍后重试";
}

function NoteTreeList({
  nodes,
  selectedPath,
  checkedPaths,
  depth = 0,
  onSelectFile,
  onToggleCheck,
  onToggleDirCheck,
}: {
  nodes: readonly NoteTreeNode[];
  selectedPath: string | null;
  checkedPaths: ReadonlySet<string>;
  depth?: number;
  onSelectFile: (relativePath: string) => void;
  onToggleCheck: (relativePath: string) => void;
  onToggleDirCheck: (dirFilePaths: readonly string[], checked: boolean) => void;
}) {
  return (
    <ul className={`notes-tree${depth > 0 ? " notes-tree-nested" : ""}`}>
      {nodes.map((node) => {
        if (node.kind === "directory") {
          const dirFiles = node.children ? collectTreeFilePaths(node.children) : [];
          const allChecked =
            dirFiles.length > 0 && dirFiles.every((filePath) => checkedPaths.has(filePath));
          return (
            <li key={node.relativePath} className="notes-tree-dir">
              <div className="notes-tree-dir-label" title={node.relativePath}>
                {dirFiles.length > 0 && (
                  <input
                    type="checkbox"
                    className="notes-sync-checkbox"
                    checked={allChecked}
                    aria-label={`勾选目录 ${node.relativePath} 下的笔记用于同步`}
                    onChange={(event) => onToggleDirCheck(dirFiles, event.target.checked)}
                  />
                )}
                <span className="notes-tree-icon" aria-hidden="true">
                  ▸
                </span>
                <span>{node.name}</span>
              </div>
              {node.children && node.children.length > 0 && (
                <NoteTreeList
                  nodes={node.children}
                  selectedPath={selectedPath}
                  checkedPaths={checkedPaths}
                  depth={depth + 1}
                  onSelectFile={onSelectFile}
                  onToggleCheck={onToggleCheck}
                  onToggleDirCheck={onToggleDirCheck}
                />
              )}
            </li>
          );
        }
        const active = node.relativePath === selectedPath;
        const checked = checkedPaths.has(node.relativePath);
        return (
          <li key={node.relativePath} className="notes-tree-file">
            <div className="notes-tree-file-row">
              <input
                type="checkbox"
                className="notes-sync-checkbox"
                checked={checked}
                aria-label={`勾选同步 ${node.relativePath}`}
                onChange={() => onToggleCheck(node.relativePath)}
              />
              <button
                type="button"
                className={`notes-tree-file-btn${active ? " active" : ""}`}
                title={node.relativePath}
                onClick={() => onSelectFile(node.relativePath)}
              >
                <span className="notes-tree-file-name">{node.name}</span>
              </button>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

export interface NotesPanelProps {
  courseId: string | null;
  courseName?: string | null;
  /** 可选文档范围聚焦 ID，透传给笔记选区精修检索。 */
  scopedDocumentIds?: readonly string[];
  /** 每次有 Diff 提案应用后递增，驱动自动刷新目录树与当前打开文件。 */
  refreshNonce?: number;
  /** 笔记同步到当前课程索引后回调（用于刷新左侧文档列表）。 */
  onNotesSynced?: (result: NoteSyncResponse) => void;
  /** 当前打开的笔记变更回调（供聊天区「存入笔记 → 追加至当前笔记」复用，Stage 5）。 */
  onActiveFileChange?: (file: NoteFileResponse | null) => void;
  /** 可选预置初始状态（供 SSR 单测无网络渲染验证）。 */
  initialMounts?: readonly NoteMount[];
  initialTree?: readonly NoteTreeNode[];
  initialFile?: NoteFileResponse | null;
  initialSnapshots?: readonly NoteSnapshot[];
  /** 可选预置已勾选待同步的笔记路径（供单测验证）。 */
  initialCheckedPaths?: readonly string[];
  /** 可选预置编辑器选区与精修提案（供 SSR 单测验证，P1.5 Stage 5）。 */
  initialSelection?: NoteSelectionState | null;
  initialRefineProposal?: UiNoteProposal | null;
}

export const NotesPanel = memo(function NotesPanel({
  courseId,
  courseName,
  scopedDocumentIds,
  refreshNonce = 0,
  onNotesSynced,
  onActiveFileChange,
  initialMounts,
  initialTree,
  initialFile = null,
  initialSnapshots,
  initialCheckedPaths,
  initialSelection = null,
  initialRefineProposal = null,
}: NotesPanelProps) {
  const [mounts, setMounts] = useState<NoteMount[]>(() =>
    initialMounts ? [...initialMounts] : [],
  );
  const [selectedMountId, setSelectedMountId] = useState<string>(
    () => initialMounts?.[0]?.id ?? "default",
  );
  const [tree, setTree] = useState<NoteTreeNode[]>(() => (initialTree ? [...initialTree] : []));
  const [loadingMounts, setLoadingMounts] = useState(!initialMounts);
  const [loadingTree, setLoadingTree] = useState(false);
  const [checkedSyncPaths, setCheckedSyncPaths] = useState<string[]>(() =>
    initialCheckedPaths ? [...initialCheckedPaths] : [],
  );

  const [selectedPath, setSelectedPath] = useState<string | null>(
    () => initialFile?.relativePath ?? null,
  );
  const [activeFile, setActiveFile] = useState<NoteFileResponse | null>(initialFile);
  const [editContent, setEditContent] = useState<string>(() => initialFile?.content ?? "");
  const [viewMode, setViewMode] = useState<"edit" | "preview">("edit");
  const [loadingFile, setLoadingFile] = useState(false);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);

  const [creatingNote, setCreatingNote] = useState(false);
  const [newNotePath, setNewNotePath] = useState("");
  const [creatingBusy, setCreatingBusy] = useState(false);

  const [snapshotsOpen, setSnapshotsOpen] = useState(Boolean(initialSnapshots?.length));
  const [snapshots, setSnapshots] = useState<NoteSnapshot[]>(() =>
    initialSnapshots ? [...initialSnapshots] : [],
  );
  const [loadingSnapshots, setLoadingSnapshots] = useState(false);
  const [rollingBackId, setRollingBackId] = useState<string | null>(null);

  const [syncing, setSyncing] = useState(false);
  const [selection, setSelection] = useState<NoteSelectionState | null>(initialSelection);
  const [refiningMode, setRefiningMode] = useState<NoteRefineMode | null>(null);
  const [refineProposal, setRefineProposal] = useState<UiNoteProposal | null>(
    initialRefineProposal,
  );
  const [refineSources, setRefineSources] = useState<ChunkHit[]>([]);
  const [panelError, setPanelError] = useState<string | null>(null);
  const [panelNotice, setPanelNotice] = useState<string | null>(null);
  const [treeCollapsed, setTreeCollapsed] = useState(false);
  const fileLoadAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      fileLoadAbortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    onActiveFileChange?.(activeFile);
  }, [activeFile, onActiveFileChange]);

  const currentMount = mounts.find((item) => item.id === selectedMountId) ?? mounts[0] ?? null;
  const isReadOnly = currentMount?.readOnly === true || activeFile?.readOnly === true;
  const isDirty = activeFile !== null && editContent !== activeFile.content;

  useEffect(() => {
    if (!isDirty || typeof window === "undefined") return;
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [isDirty]);
  const fileCount = countTreeFiles(tree);
  const courseSubdir =
    selectedMountId === "default" ? suggestCourseNoteSubdir(courseName) : null;
  const checkedPathSet = new Set(checkedSyncPaths);
  const syncPlan = resolveSyncSelectionPlan({
    checkedPaths: checkedSyncPaths,
    activePath: selectedPath,
    courseSubdir,
    tree,
  });

  const loadTree = useCallback(async (mountId: string, signal?: AbortSignal): Promise<void> => {
    setLoadingTree(true);
    setPanelError(null);
    try {
      const response = await fetchNoteTree(mountId, signal);
      setTree(response.nodes);
    } catch (error) {
      if (signal?.aborted) return;
      setPanelError(describeError(error));
    } finally {
      if (!signal?.aborted) setLoadingTree(false);
    }
  }, []);

  const loadFile = useCallback(
    async (mountId: string, path: string, signal?: AbortSignal): Promise<void> => {
      setLoadingFile(true);
      setPanelError(null);
      setConflict(false);
      try {
        const file = await fetchNoteFile(mountId, path, signal);
        setActiveFile(file);
        setEditContent(file.content);
        setSelectedPath(file.relativePath);
        setViewMode(file.readOnly ? "preview" : "edit");
      } catch (error) {
        if (signal?.aborted) return;
        setPanelError(describeError(error));
      } finally {
        if (!signal?.aborted) setLoadingFile(false);
      }
    },
    [],
  );

  const loadSnapshots = useCallback(
    async (mountId: string, path: string, signal?: AbortSignal): Promise<void> => {
      setLoadingSnapshots(true);
      try {
        const list = await fetchNoteSnapshots(mountId, path, signal);
        setSnapshots(list);
      } catch (error) {
        if (signal?.aborted) return;
        setPanelError(describeError(error));
      } finally {
        if (!signal?.aborted) setLoadingSnapshots(false);
      }
    },
    [],
  );

  // 初始化加载挂载列表
  useEffect(() => {
    if (initialMounts) return;
    const controller = new AbortController();
    setLoadingMounts(true);
    fetchNoteMounts(controller.signal)
      .then((list) => {
        setMounts(list);
        setSelectedMountId((previous) =>
          list.length > 0 && !list.some((item) => item.id === previous) ? list[0]!.id : previous,
        );
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setPanelError(describeError(error));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingMounts(false);
      });
    return () => controller.abort();
  }, [initialMounts]);

  // 切换挂载源或收到外部 refreshNonce 时加载目录树
  useEffect(() => {
    if (initialTree && refreshNonce === 0) return;
    if (!selectedMountId) return;
    const controller = new AbortController();
    void loadTree(selectedMountId, controller.signal);
    return () => controller.abort();
  }, [selectedMountId, refreshNonce, initialTree, loadTree]);

  // 收到外部 Diff 应用刷新信号时，若当前未处于未保存编辑态，则刷新当前打开的文件与快照
  useEffect(() => {
    if (refreshNonce === 0 || !selectedPath) return;
    const controller = new AbortController();
    if (!isDirty) {
      void loadFile(selectedMountId, selectedPath, controller.signal);
    }
    if (snapshotsOpen) {
      void loadSnapshots(selectedMountId, selectedPath, controller.signal);
    }
    return () => controller.abort();
  }, [refreshNonce]);

  // 展开历史快照时按需加载
  useEffect(() => {
    if (!snapshotsOpen || !selectedPath) return;
    if (initialSnapshots && refreshNonce === 0 && activeFile?.relativePath === selectedPath) return;
    const controller = new AbortController();
    void loadSnapshots(selectedMountId, selectedPath, controller.signal);
    return () => controller.abort();
  }, [snapshotsOpen, selectedMountId, selectedPath, initialSnapshots, refreshNonce, activeFile?.relativePath, loadSnapshots]);

  function handleSelectMount(nextMountId: string): void {
    if (nextMountId === selectedMountId) return;
    if (
      isDirty &&
      typeof window !== "undefined" &&
      !window.confirm("当前笔记有未保存的修改，切换笔记目录将丢弃这些改动，确定继续吗？")
    ) {
      return;
    }
    fileLoadAbortRef.current?.abort();
    setSelectedMountId(nextMountId);
    setSelectedPath(null);
    setCheckedSyncPaths([]);
    setActiveFile(null);
    setEditContent("");
    setSelection(null);
    setRefineProposal(null);
    setRefineSources([]);
    setSnapshots([]);
    setSnapshotsOpen(false);
    setCreatingNote(false);
    setConflict(false);
    setPanelError(null);
    setPanelNotice(null);
  }

  function handleToggleCheck(relativePath: string): void {
    setCheckedSyncPaths((previous) =>
      previous.includes(relativePath)
        ? previous.filter((item) => item !== relativePath)
        : [...previous, relativePath],
    );
  }

  function handleToggleDirCheck(dirFilePaths: readonly string[], checked: boolean): void {
    setCheckedSyncPaths((previous) => {
      const next = new Set(previous);
      for (const filePath of dirFilePaths) {
        if (checked) next.add(filePath);
        else next.delete(filePath);
      }
      return [...next];
    });
  }

  function handleSelectFile(relativePath: string): void {
    if (relativePath === selectedPath && activeFile !== null) return;
    if (
      isDirty &&
      typeof window !== "undefined" &&
      !window.confirm("当前笔记有未保存的修改，切换文件将丢弃这些改动，确定继续吗？")
    ) {
      return;
    }
    fileLoadAbortRef.current?.abort();
    const controller = new AbortController();
    fileLoadAbortRef.current = controller;
    setSnapshots([]);
    setSelection(null);
    setRefineProposal(null);
    setRefineSources([]);
    setPanelNotice(null);
    void loadFile(selectedMountId, relativePath, controller.signal);
    if (snapshotsOpen) {
      void loadSnapshots(selectedMountId, relativePath, controller.signal);
    }
  }

  async function handleCreateNote(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (creatingBusy || currentMount?.readOnly) return;
    const normalized = normalizeNewNotePath(newNotePath);
    if (!normalized) {
      setPanelError("文件名不合法：请使用相对路径，避免 .. 或隐藏目录（如 os/deadlock.md）。");
      return;
    }
    setCreatingBusy(true);
    setPanelError(null);
    setPanelNotice(null);
    try {
      const title = normalized.split("/").pop()?.replace(ALLOWED_NOTE_EXT, "") ?? "新笔记";
      const created = await saveNoteFile({
        mountId: selectedMountId,
        path: normalized,
        content: `# ${title}\n\n`,
      });
      setCreatingNote(false);
      setNewNotePath("");
      setActiveFile(created);
      setEditContent(created.content);
      setSelectedPath(created.relativePath);
      setViewMode("edit");
      setSnapshots([]);
      setPanelNotice(`已创建笔记 ${created.relativePath}`);
      await loadTree(selectedMountId);
    } catch (error) {
      setPanelError(describeError(error));
    } finally {
      setCreatingBusy(false);
    }
  }

  async function handleSave(): Promise<NoteFileResponse | null> {
    if (!activeFile || saving || isReadOnly || !isDirty) return activeFile;
    setSaving(true);
    setPanelError(null);
    setPanelNotice(null);
    setConflict(false);
    try {
      const saved = await saveNoteFile({
        mountId: activeFile.mountId,
        path: activeFile.relativePath,
        content: editContent,
        baseHash: activeFile.contentHash,
      });
      setActiveFile(saved);
      setEditContent(saved.content);
      setPanelNotice(
        saved.snapshotId
          ? "已保存，修改前版本已自动生成历史快照。"
          : "已保存笔记。",
      );
      if (snapshotsOpen) {
        await loadSnapshots(saved.mountId, saved.relativePath);
      }
      return saved;
    } catch (error) {
      if (error instanceof ApiError && error.code === "note_conflict") {
        setConflict(true);
      }
      setPanelError(describeError(error));
      return null;
    } finally {
      setSaving(false);
    }
  }

  /** 选区感知 AI 协同精修（P1.5 Stage 5 / ADR-027）：自动经 NotesService.createProposal 生成 Diff 提案。 */
  async function handleRefineSelection(mode: NoteRefineMode): Promise<void> {
    if (!courseId || !activeFile || !selection || refiningMode || isReadOnly) return;
    setPanelError(null);
    setPanelNotice(null);

    let targetFile = activeFile;
    if (isDirty) {
      const saved = await handleSave();
      if (!saved) return;
      targetFile = saved;
    }

    setRefiningMode(mode);
    try {
      const result = await refineNoteSelection({
        courseId,
        mountId: targetFile.mountId,
        path: targetFile.relativePath,
        selectedText: selection.text,
        selectionStart: selection.start,
        selectionEnd: selection.end,
        mode,
        ...(scopedDocumentIds && scopedDocumentIds.length > 0
          ? { documentIds: [...scopedDocumentIds] }
          : {}),
      });
      setRefineProposal({
        id: result.proposal.id,
        mountId: result.proposal.mountId,
        relativePath: result.proposal.relativePath,
        summary: result.proposal.summary,
        diffText: result.proposal.diffText,
        status: result.proposal.status,
        error: null,
        busy: false,
      });
      setRefineSources(result.sources);
      setPanelNotice("已生成选区 AI 精修 Diff 提案，请预览确认后应用。");
    } catch (error) {
      setPanelError(describeError(error));
    } finally {
      setRefiningMode(null);
    }
  }

  async function handleApplyRefineProposal(proposalId: string): Promise<void> {
    if (!refineProposal || refineProposal.id !== proposalId) return;
    setRefineProposal((previous) =>
      previous ? { ...previous, busy: true, error: null } : previous,
    );
    try {
      const applied = await applyNoteProposal(proposalId);
      setActiveFile(applied.file);
      setEditContent(applied.file.content);
      setSelection(null);
      setRefineProposal((previous) =>
        previous ? { ...previous, status: "applied", busy: false, error: null } : previous,
      );
      setPanelNotice("已应用 AI 选区精修提案，修改前版本已自动保存为历史快照。");
      if (snapshotsOpen) {
        await loadSnapshots(applied.file.mountId, applied.file.relativePath);
      }
    } catch (error) {
      const stale = error instanceof ApiError && error.code === "proposal_stale";
      setRefineProposal((previous) =>
        previous
          ? {
              ...previous,
              status: stale ? "stale" : previous.status,
              busy: false,
              error: describeError(error),
            }
          : previous,
      );
    }
  }

  async function handleRejectRefineProposal(proposalId: string): Promise<void> {
    if (!refineProposal || refineProposal.id !== proposalId) return;
    setRefineProposal((previous) =>
      previous ? { ...previous, busy: true, error: null } : previous,
    );
    try {
      await rejectNoteProposal(proposalId);
      setRefineProposal((previous) =>
        previous ? { ...previous, status: "rejected", busy: false, error: null } : previous,
      );
      setPanelNotice("已拒绝选区精修提案，原笔记未作修改。");
    } catch (error) {
      setRefineProposal((previous) =>
        previous ? { ...previous, busy: false, error: describeError(error) } : previous,
      );
    }
  }

  async function handleRollback(snapshotId: string): Promise<void> {
    if (!activeFile || rollingBackId || isReadOnly) return;
    setRollingBackId(snapshotId);
    setPanelError(null);
    setPanelNotice(null);
    setConflict(false);
    try {
      const result = await rollbackNoteSnapshot(snapshotId);
      setActiveFile(result.file);
      setEditContent(result.file.content);
      setPanelNotice("已回滚至历史快照，回滚前版本已自动备份（可再次回滚）。");
      await loadSnapshots(result.file.mountId, result.file.relativePath);
    } catch (error) {
      setPanelError(describeError(error));
    } finally {
      setRollingBackId(null);
    }
  }

  async function handleSyncToCourse(syncAll = false): Promise<void> {
    if (!courseId || syncing) return;
    const targetPaths = syncAll ? undefined : syncPlan.paths;
    if (!syncAll && (!targetPaths || targetPaths.length === 0)) {
      setPanelError("请先勾选要同步的笔记（或打开当前笔记），避免将整个笔记库混入当前课程索引。");
      return;
    }
    setSyncing(true);
    setPanelError(null);
    setPanelNotice(null);
    try {
      const result = await syncNotesToCourse({
        courseId,
        mountId: selectedMountId,
        ...(targetPaths && targetPaths.length > 0 ? { paths: targetPaths } : {}),
      });
      setPanelNotice(formatSyncSummary(result));
      onNotesSynced?.(result);
    } catch (error) {
      setPanelError(describeError(error));
    } finally {
      setSyncing(false);
    }
  }

  return (
    <div
      className="notes-panel"
      aria-label="笔记工作区"
      onKeyDown={(event) => {
        if (matchGlobalShortcut(event) === "save-note") {
          event.preventDefault();
          if (activeFile && !isReadOnly && isDirty && !saving) {
            void handleSave();
          }
        }
      }}
    >
      <div className="notes-toolbar">
        <div className="notes-mount-row">
          <label className="notes-mount-select-wrap">
            <span className="sr-only">选择笔记目录</span>
            <select
              className="notes-mount-select"
              value={selectedMountId}
              disabled={loadingMounts || mounts.length === 0}
              onChange={(event) => handleSelectMount(event.target.value)}
              aria-label="笔记挂载源"
            >
              {mounts.length === 0 ? (
                <option value="default">默认笔记库</option>
              ) : (
                mounts.map((mount) => (
                  <option key={mount.id} value={mount.id}>
                    {mount.label}
                    {mount.readOnly ? "（只读）" : ""}
                  </option>
                ))
              )}
            </select>
          </label>
          {currentMount?.readOnly && (
            <span className="notes-readonly-badge" title="该外部挂载目录为只读保护，不可直接覆写">
              只读
            </span>
          )}
          <button
            type="button"
            className="text-button subtle"
            disabled={loadingTree}
            onClick={() => void loadTree(selectedMountId)}
            title="刷新目录树"
          >
            {loadingTree ? "刷新中…" : "刷新"}
          </button>
        </div>

        <div className="notes-sync-row">
          <button
            type="button"
            className="primary-button notes-sync-btn"
            disabled={!courseId || syncing || syncPlan.mode === "none"}
            title={
              !courseId
                ? "请先在左侧选择一门课程"
                : syncPlan.mode === "none"
                  ? "请勾选文件列表中的笔记或打开单篇笔记后再精确同步至当前课程"
                  : `按内容哈希幂等同步指定笔记至「${courseName ?? "当前课程"}」索引`
            }
            onClick={() => void handleSyncToCourse(false)}
          >
            {syncing ? "同步中…" : syncPlan.buttonLabel}
          </button>
          {checkedSyncPaths.length > 0 && (
            <button
              type="button"
              className="text-button subtle"
              disabled={syncing}
              onClick={() => setCheckedSyncPaths([])}
              title="清空勾选"
            >
              清空勾选
            </button>
          )}
        </div>
        {courseSubdir && (
          <div className="notes-course-subdir-hint" title="推荐按课程子目录归档笔记，便于分课精确同步">
            <span>本课推荐目录：</span>
            <code>{courseSubdir}/</code>
          </div>
        )}
      </div>

      {panelError && (
        <div className="notes-banner notes-banner-error" role="alert">
          <span>{panelError}</span>
          {conflict && activeFile && (
            <button
              type="button"
              className="text-button"
              onClick={() => void loadFile(activeFile.mountId, activeFile.relativePath)}
            >
              加载最新版本
            </button>
          )}
        </div>
      )}
      {panelNotice && (
        <div className="notes-banner notes-banner-ok" role="status">
          {panelNotice}
        </div>
      )}

      <div className="notes-tree-section">
        <div className="notes-section-head">
          <button
            type="button"
            className="text-button subtle notes-section-title"
            aria-expanded={!treeCollapsed}
            onClick={() => setTreeCollapsed((prev) => !prev)}
          >
            {treeCollapsed ? "▸ " : "▾ "}
            文件列表{fileCount > 0 ? ` (${fileCount})` : ""}
          </button>
          {!currentMount?.readOnly && (
            <button
              type="button"
              className="text-button"
              onClick={() => {
                setCreatingNote((open) => {
                  const nextOpen = !open;
                  if (nextOpen && !newNotePath.trim() && courseSubdir) {
                    setNewNotePath(`${courseSubdir}/`);
                  }
                  return nextOpen;
                });
                setPanelError(null);
              }}
            >
              {creatingNote ? "取消" : "+ 新建笔记"}
            </button>
          )}
        </div>

        {creatingNote && !currentMount?.readOnly && (
          <form className="notes-create-form" onSubmit={(event) => void handleCreateNote(event)}>
            <input
              value={newNotePath}
              onChange={(event) => setNewNotePath(event.target.value)}
              placeholder={courseSubdir ? `例如：${courseSubdir}/summary.md` : "例如：os/deadlock.md"}
              aria-label="新建笔记相对路径"
              disabled={creatingBusy}
              required
            />
            <button
              type="submit"
              className="primary-button notes-small-btn"
              disabled={creatingBusy || !newNotePath.trim()}
            >
              {creatingBusy ? "创建中…" : "创建"}
            </button>
          </form>
        )}

        {!treeCollapsed &&
          (loadingTree && tree.length === 0 ? (
            <p className="muted notes-empty-hint">正在加载目录树…</p>
          ) : tree.length === 0 ? (
            <p className="muted notes-empty-hint">
              {currentMount?.readOnly
                ? "该只读目录暂无可展示的 Markdown / 文本笔记。"
                : "暂无笔记。点击「+ 新建笔记」或让助手帮你沉淀学习总结。"}
            </p>
          ) : (
            <div className="notes-tree-scroll">
              <NoteTreeList
                nodes={tree}
                selectedPath={selectedPath}
                checkedPaths={checkedPathSet}
                onSelectFile={handleSelectFile}
                onToggleCheck={handleToggleCheck}
                onToggleDirCheck={handleToggleDirCheck}
              />
            </div>
          ))}
      </div>

      <div className="notes-editor-section">
        {loadingFile ? (
          <p className="muted notes-empty-hint">正在读取笔记…</p>
        ) : !activeFile ? (
          <div className="notes-empty-editor">
            <p className="muted">
              从上方选择一篇笔记查看或编辑。对已有笔记的修改会在覆盖前自动生成可回滚快照；
              Agent 修改已有笔记时会在聊天流弹出 Diff 提案待你确认。
            </p>
          </div>
        ) : (
          <>
            <div className="notes-file-header">
              <div className="notes-file-path-wrap">
                <span className="notes-file-path" title={activeFile.relativePath}>
                  {activeFile.relativePath}
                </span>
                {isDirty && <span className="notes-dirty-dot" title="有未保存修改" />}
              </div>
              <div className="notes-file-actions">
                <button
                  type="button"
                  className={`notes-mode-btn${viewMode === "edit" ? " active" : ""}`}
                  onClick={() => setViewMode("edit")}
                  disabled={isReadOnly}
                >
                  编辑
                </button>
                <button
                  type="button"
                  className={`notes-mode-btn${viewMode === "preview" ? " active" : ""}`}
                  onClick={() => setViewMode("preview")}
                >
                  预览
                </button>
                {!isReadOnly && (
                  <button
                    type="button"
                    className="primary-button notes-small-btn"
                    disabled={saving || !isDirty}
                    onClick={() => void handleSave()}
                    title="保存笔记（覆盖前自动创建历史快照）"
                  >
                    {saving ? "保存中…" : "保存"}
                  </button>
                )}
              </div>
            </div>

            {viewMode === "preview" || isReadOnly ? (
              <div className="notes-markdown-preview">
                <MarkdownContent content={editContent} />
              </div>
            ) : (
              <>
                {selection && courseId && (
                  <div
                    className="notes-cowriter-bar"
                    role="toolbar"
                    aria-label="选区 AI 协同精修"
                  >
                    <span className="notes-cowriter-label">
                      <SparklesIcon size={12} />
                      <span>已选 {selection.text.trim().length} 字</span>
                    </span>
                    <div className="notes-cowriter-actions">
                      {NOTE_REFINE_ACTIONS.map((action) => (
                        <button
                          key={action.mode}
                          type="button"
                          className="notes-cowriter-btn"
                          disabled={refiningMode !== null || saving}
                          title={action.title}
                          onClick={() => void handleRefineSelection(action.mode)}
                        >
                          {refiningMode === action.mode ? "生成中…" : action.label}
                        </button>
                      ))}
                      <button
                        type="button"
                        className="icon-button"
                        aria-label="清除选区浮条"
                        onClick={() => setSelection(null)}
                      >
                        <XIcon size={11} />
                      </button>
                    </div>
                  </div>
                )}
                <textarea
                  className="notes-textarea"
                  value={editContent}
                  onChange={(event) => {
                    setEditContent(event.target.value);
                    setSelection(null);
                  }}
                  onSelect={(event) => {
                    const target = event.currentTarget;
                    setSelection(
                      extractEditorSelection(
                        target.value,
                        target.selectionStart,
                        target.selectionEnd,
                      ),
                    );
                  }}
                  onKeyDown={(event) => {
                    if (matchGlobalShortcut(event) === "save-note") {
                      event.preventDefault();
                      void handleSave();
                    }
                  }}
                  aria-label={`编辑笔记 ${activeFile.relativePath}`}
                  title="支持 Ctrl/Cmd + S 快速保存；划选任意文本可唤起 AI 协同精修"
                  spellCheck={false}
                />
                {refineProposal && (
                  <div className="notes-refine-proposal-wrap">
                    <NoteProposalCard
                      proposal={refineProposal}
                      onApply={(id) => void handleApplyRefineProposal(id)}
                      onReject={(id) => void handleRejectRefineProposal(id)}
                    />
                    {refineSources.length > 0 && (
                      <p className="notes-refine-sources-hint">
                        参考课程依据：
                        {refineSources
                          .map((hit) => `《${hit.documentTitle}》p.${hit.pageStart}`)
                          .join("、")}
                      </p>
                    )}
                  </div>
                )}
              </>
            )}

            <div className="notes-snapshots-section">
              <button
                type="button"
                className="notes-snapshots-toggle"
                aria-expanded={snapshotsOpen}
                onClick={() => setSnapshotsOpen((open) => !open)}
              >
                <span>{snapshotsOpen ? "▾ 历史快照" : "▸ 历史快照"}</span>
                {snapshots.length > 0 && <span className="count-badge">{snapshots.length}</span>}
              </button>
              {snapshotsOpen && (
                <div className="notes-snapshots-body">
                  {loadingSnapshots ? (
                    <p className="muted">正在加载快照…</p>
                  ) : snapshots.length === 0 ? (
                    <p className="muted">
                      暂无历史快照。保存覆盖或应用 Agent 修改提案时会自动保留历史版本。
                    </p>
                  ) : (
                    <ul className="notes-snapshot-list">
                      {snapshots.map((snapshot) => (
                        <li key={snapshot.id} className="notes-snapshot-row">
                          <div className="notes-snapshot-meta">
                            <span className="notes-snapshot-reason">
                              {SNAPSHOT_REASON_LABEL[snapshot.reason]}
                            </span>
                            <span className="notes-snapshot-time">
                              {formatSnapshotTime(snapshot.createdAt)} ·{" "}
                              <code>{snapshot.contentHash.slice(0, 8)}</code>
                            </span>
                          </div>
                          {!isReadOnly && (
                            <button
                              type="button"
                              className="secondary-button notes-small-btn"
                              disabled={rollingBackId !== null}
                              onClick={() => void handleRollback(snapshot.id)}
                            >
                              {rollingBackId === snapshot.id ? "回滚中…" : "回滚"}
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
});
