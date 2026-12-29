import { memo, useEffect, useMemo, useRef, useState } from "react";

import type {
  Course,
  CourseDetailResponse,
  Document,
  DocumentStatus,
  Session,
  UpdateCourseRequest,
  UpdateDocumentRequest,
} from "@study-agent/shared";

import type { UploadDocumentOptions } from "../api/client";
import {
  BookOpenIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronsUpDownIcon,
  FileTextIcon,
  LinkIcon,
  ListTreeIcon,
  MessageSquareIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  TrashIcon,
  UploadIcon,
} from "./Icons";

export type DocumentSortMode = "name" | "created";
export const SIDEBAR_DOCS_COLLAPSED_KEY = "study-agent:sidebar-docs-collapsed:v1";
export const SIDEBAR_DOCS_SORT_KEY = "study-agent:sidebar-docs-sort:v1";

/**
 * 课程资料列表排序（ADR-031 / I-51）：
 * - 默认按标题自然顺序（`numeric: true`，避免 `08→09→10→07…` 上传乱序）；
 * - 可切换按上传时间升序。
 */
export function sortCourseDocuments(
  documents: readonly Document[],
  mode: DocumentSortMode,
): Document[] {
  const copy = [...documents];
  if (mode === "created") {
    return copy.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }
  return copy.sort((a, b) => {
    const byTitle = a.title.localeCompare(b.title, "zh-CN", {
      numeric: true,
      sensitivity: "base",
    });
    if (byTitle !== 0) return byTitle;
    return a.createdAt.localeCompare(b.createdAt);
  });
}

export function readStoredDocsCollapsed(
  storage?: Pick<Storage, "getItem"> | null,
): boolean {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    return store?.getItem(SIDEBAR_DOCS_COLLAPSED_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeStoredDocsCollapsed(
  collapsed: boolean,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    store?.setItem(SIDEBAR_DOCS_COLLAPSED_KEY, collapsed ? "1" : "0");
  } catch {
    // 隐私模式静默忽略
  }
}

export function readStoredDocsSortMode(
  storage?: Pick<Storage, "getItem"> | null,
): DocumentSortMode {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    const val = store?.getItem(SIDEBAR_DOCS_SORT_KEY);
    return val === "created" ? "created" : "name";
  } catch {
    return "name";
  }
}

export function writeStoredDocsSortMode(
  mode: DocumentSortMode,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const store = storage ?? (typeof window !== "undefined" ? window.localStorage : null);
    store?.setItem(SIDEBAR_DOCS_SORT_KEY, mode);
  } catch {
    // 隐私模式静默忽略
  }
}

const STATUS_LABEL: Record<DocumentStatus, string> = {
  queued: "排队中",
  parsing: "解析中",
  chunking: "分块中",
  embedding: "向量化",
  indexing: "索引中",
  ready: "已就绪",
  failed: "失败",
};

const UPLOADABLE_EXT_RE = /\.(?:pdf|md|markdown|txt)$/iu;

const FILENAME_STOPWORDS = new Set([
  "lec",
  "lecture",
  "slide",
  "slides",
  "note",
  "notes",
  "transcript",
  "audio",
  "video",
  "record",
  "recording",
  "chapter",
  "ch",
  "week",
  "wk",
  "part",
  "pdf",
  "txt",
  "md",
  "srt",
  "vtt",
  "课堂实录",
  "实录",
  "转录",
  "课件",
  "讲义",
]);

function stripExtension(name: string): string {
  return name.replace(/\.[^./\\]+$/u, "").trim();
}

function extractChapterNumbers(text: string): number[] {
  const stem = stripExtension(text);
  const nums = new Set<number>();
  const patterns = [
    /第\s*(\d{1,3})\s*[讲章节课周]/gu,
    /(?:lec(?:ture)?|ch(?:apter)?|week|wk|lesson|part|unit|slide)[_\-\s.]*0*(\d{1,3})(?!\d)/giu,
    /^0*(\d{1,3})(?:[_\-\s.]|[^\d]|$)/gu,
    /(?:^|[_\-\s])0*(\d{1,3})(?=$|[_\-\s])/gu,
  ];
  for (const pattern of patterns) {
    for (const match of stem.matchAll(pattern)) {
      const value = Number.parseInt(match[1] ?? "", 10);
      if (Number.isInteger(value) && value >= 0 && value <= 200) {
        nums.add(value);
      }
    }
  }
  return [...nums];
}

function extractMeaningfulTokens(text: string): Set<string> {
  const stem = stripExtension(text).toLowerCase();
  const tokens = new Set<string>();
  for (const token of stem.match(/[a-z]{2,}|[\u4e00-\u9fff]{2,}/gu) ?? []) {
    if (!FILENAME_STOPWORDS.has(token)) {
      tokens.add(token);
    }
  }
  return tokens;
}

/**
 * 按文件名章节序号（如 `lec02` → `02_Storage.pdf`、`第3讲实录` → `03_...`）或关键词重叠
 * 自动推荐最匹配的同课程主课件 PDF（I-45 / ADR-027）。
 */
export function recommendLinkedPdf(
  filename: string,
  pdfDocuments: readonly Document[],
): Document | null {
  if (!filename.trim() || pdfDocuments.length === 0) return null;

  const targetNums = extractChapterNumbers(filename);
  if (targetNums.length > 0) {
    const targetNumSet = new Set(targetNums);
    const matchedByNumber = pdfDocuments.filter((pdf) =>
      extractChapterNumbers(pdf.title).some((n) => targetNumSet.has(n)),
    );
    if (matchedByNumber.length === 1) return matchedByNumber[0]!;
    if (matchedByNumber.length > 1) {
      // 多个同序号 PDF 时按词项重叠打破平局
      const fileTokens = extractMeaningfulTokens(filename);
      let best = matchedByNumber[0]!;
      let bestScore = -1;
      for (const pdf of matchedByNumber) {
        const pdfTokens = extractMeaningfulTokens(pdf.title);
        let overlap = 0;
        for (const t of fileTokens) {
          if (pdfTokens.has(t)) overlap += 1;
        }
        if (overlap > bestScore) {
          bestScore = overlap;
          best = pdf;
        }
      }
      return best;
    }
  }

  const fileTokens = extractMeaningfulTokens(filename);
  if (fileTokens.size === 0) return null;
  let bestDoc: Document | null = null;
  let bestScore = 0;
  for (const pdf of pdfDocuments) {
    const pdfTokens = extractMeaningfulTokens(pdf.title);
    let overlap = 0;
    for (const token of fileTokens) {
      if (pdfTokens.has(token)) overlap += 1;
    }
    if (overlap > bestScore) {
      bestScore = overlap;
      bestDoc = pdf;
    }
  }
  return bestDoc;
}

/** 过滤拖拽或批量选择中的受支持课件文件。 */
export function filterUploadableDocuments(files: readonly File[]): File[] {
  return files.filter((file) => UPLOADABLE_EXT_RE.test(file.name));
}

function formatTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("zh-CN", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export interface SidebarProps {
  courses: Course[];
  detail: CourseDetailResponse | null;
  sessions: Session[];
  selectedCourseId: string | null;
  selectedSessionId: string | null;
  loadingCourses: boolean;
  loadingCourse: boolean;
  uploading: boolean;
  /** P1.5 Stage 4：批量上传进度文案（如 `2/4`）。 */
  uploadProgressLabel?: string | null;
  /** P1.5 Stage 4：当前右侧正在预览的文档 ID。 */
  activePreviewDocumentId?: string | null;
  /** P1.5 Stage 4：当前已勾选的范围聚焦文档 ID 列表。 */
  scopedDocumentIds?: readonly string[];
  /** 可选：测试或受控场景下预设资料折叠状态与排序模式。 */
  defaultDocsCollapsed?: boolean;
  defaultDocsSortMode?: DocumentSortMode;
  /** 外部递增触发打开「新建课程」表单（例如 ChatPanel 空态 CTA）。 */
  openCreateCourseNonce?: number;
  /** 拖拽或选择到不支持的文件类型时的提示回调。 */
  onUnsupportedFiles?: (message: string) => void;
  onSelectCourse: (courseId: string) => void;
  onSelectSession: (sessionId: string) => void;
  onNewSession: () => void;
  onRenameSession: (sessionId: string, title: string) => Promise<boolean>;
  onDeleteSession: (sessionId: string) => Promise<void>;
  onCreateCourse: (name: string, description: string) => Promise<boolean>;
  onUpdateCourse?: (courseId: string, input: UpdateCourseRequest) => Promise<boolean>;
  onDeleteCourse?: (courseId: string) => Promise<void>;
  onUpload: (file: File, options?: UploadDocumentOptions) => Promise<void>;
  onUploadBatch?: (files: readonly File[]) => Promise<void>;
  onPreviewDocument?: (document: Document, options?: { openOutline?: boolean }) => void;
  onToggleScopeDocument?: (documentId: string) => void;
  onClearScope?: () => void;
  onUpdateDocument?: (documentId: string, input: UpdateDocumentRequest) => Promise<boolean>;
  onDeleteDocument?: (documentId: string) => Promise<void>;
  onReindex: (documentId: string) => Promise<void>;
  onReindexAllDocuments?: () => Promise<void>;
  onSummarize?: (documentId: string) => Promise<void>;
}

function SessionRow({
  session,
  active,
  onSelect,
  onRename,
  onDelete,
}: {
  session: Session;
  active: boolean;
  onSelect: (sessionId: string) => void;
  onRename: (sessionId: string, title: string) => Promise<boolean>;
  onDelete: (sessionId: string) => Promise<void>;
}) {
  const displayTitle = session.title?.trim() ? session.title : "新对话";
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [draftTitle, setDraftTitle] = useState(displayTitle);
  const [busy, setBusy] = useState(false);

  function startEditing(): void {
    setDraftTitle(session.title ?? "");
    setConfirmDelete(false);
    setEditing(true);
  }

  async function submitRename(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const trimmed = draftTitle.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    try {
      const ok = await onRename(session.id, trimmed);
      if (ok) setEditing(false);
    } finally {
      setBusy(false);
    }
  }

  async function remove(): Promise<void> {
    if (busy) return;
    setBusy(true);
    try {
      await onDelete(session.id);
    } finally {
      setBusy(false);
    }
  }

  if (editing) {
    return (
      <li className={`session-row${active ? " active" : ""}`}>
        <form
          className="session-rename-form"
          onSubmit={(event) => void submitRename(event)}
        >
          <input
            value={draftTitle}
            onChange={(event) => setDraftTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                setEditing(false);
              }
            }}
            placeholder="输入对话标题"
            maxLength={200}
            aria-label="对话标题"
            autoFocus
            disabled={busy}
          />
          <button
            type="submit"
            className="session-action-btn"
            disabled={busy || !draftTitle.trim()}
          >
            保存
          </button>
          <button
            type="button"
            className="session-action-btn"
            onClick={() => setEditing(false)}
            disabled={busy}
          >
            取消
          </button>
        </form>
      </li>
    );
  }

  return (
    <li className={`session-row${active ? " active" : ""}`}>
      <button
        type="button"
        className="session-item"
        onClick={() => onSelect(session.id)}
      >
        <span className="session-title" title={displayTitle}>
          {displayTitle}
        </span>
        <span className="session-time">{formatTime(session.updatedAt)}</span>
      </button>
      <div className="session-actions">
        {confirmDelete ? (
          <>
            <button
              type="button"
              className="session-action-btn danger"
              onClick={() => void remove()}
              disabled={busy}
              aria-label={`确认删除对话 ${displayTitle}`}
            >
              {busy ? "…" : "确认"}
            </button>
            <button
              type="button"
              className="session-action-btn"
              onClick={() => setConfirmDelete(false)}
              disabled={busy}
            >
              取消
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="session-action-btn"
              onClick={startEditing}
              disabled={busy}
              aria-label={`重命名对话 ${displayTitle}`}
              title="重命名"
            >
              改名
            </button>
            <button
              type="button"
              className="session-action-btn danger"
              onClick={() => setConfirmDelete(true)}
              disabled={busy}
              aria-label={`删除对话 ${displayTitle}`}
              title="删除对话"
            >
              删除
            </button>
          </>
        )}
      </div>
    </li>
  );
}

function formatDocumentKindMeta(
  document: Document,
  titleById: ReadonlyMap<string, string>,
): string {
  if (document.kind === "pdf") {
    return document.pageCount ? `${document.pageCount}p` : "PDF";
  }
  if (document.kind === "transcript") {
    const mode = document.alignmentMode ?? (document.linkedDocumentId ? "single" : "none");
    if (mode === "auto") {
      return "实录 · 自动对齐全部课件";
    }
    if (mode === "multi") {
      const count = document.linkedDocumentIds?.length ?? 0;
      return count > 0 ? `实录 · 关联 ${count} 份课件` : "实录 · 多课件对齐";
    }
    if (document.linkedDocumentId) {
      const linkedTitle = titleById.get(document.linkedDocumentId);
      return linkedTitle ? `实录 · 关联《${linkedTitle}》` : "实录 · 已关联课件";
    }
    return "独立实录";
  }
  return document.pageCount ? `笔记 · ${document.pageCount}p` : "笔记";
}

function DocumentRow({
  document,
  titleById,
  pdfDocuments,
  activePreview,
  scoped,
  onPreview,
  onToggleScope,
  onUpdateDocument,
  onDeleteDocument,
  onReindex,
  onSummarize,
}: {
  document: Document;
  titleById: ReadonlyMap<string, string>;
  pdfDocuments: readonly Document[];
  activePreview: boolean;
  scoped: boolean;
  onPreview?: (document: Document, options?: { openOutline?: boolean }) => void;
  onToggleScope?: (documentId: string) => void;
  onUpdateDocument?: (documentId: string, input: UpdateDocumentRequest) => Promise<boolean>;
  onDeleteDocument?: (documentId: string) => Promise<void>;
  onReindex: (documentId: string) => Promise<void>;
  onSummarize?: (documentId: string) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [summarizing, setSummarizing] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [draftTitle, setDraftTitle] = useState(document.title);
  const [linking, setLinking] = useState(false);
  const [draftLinkMode, setDraftLinkMode] = useState<string>(
    document.alignmentMode === "auto"
      ? "__auto__"
      : document.alignmentMode === "multi"
        ? "__multi__"
        : (document.linkedDocumentId ?? ""),
  );
  const [draftMultiIds, setDraftMultiIds] = useState<string[]>(
    document.linkedDocumentIds ?? (document.linkedDocumentId ? [document.linkedDocumentId] : []),
  );
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const terminal = document.status === "ready" || document.status === "failed";
  const summaryStatus = document.summaryStatus ?? "none";
  const isTranscript = document.kind === "transcript";
  const isReady = document.status === "ready";
  const isFailed = document.status === "failed";
  const kindMeta = formatDocumentKindMeta(document, titleById);

  async function retry(): Promise<void> {
    setBusy(true);
    try {
      await onReindex(document.id);
    } finally {
      setBusy(false);
    }
  }

  async function triggerSummary(): Promise<void> {
    if (!onSummarize || summarizing) return;
    setSummarizing(true);
    try {
      await onSummarize(document.id);
    } finally {
      setSummarizing(false);
    }
  }

  async function submitRename(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!onUpdateDocument || !draftTitle.trim() || busy) return;
    setBusy(true);
    try {
      const ok = await onUpdateDocument(document.id, { title: draftTitle.trim() });
      if (ok) setRenaming(false);
    } finally {
      setBusy(false);
    }
  }

  async function submitLink(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!onUpdateDocument || busy) return;
    if (draftLinkMode === "__multi__" && draftMultiIds.length === 0) return;
    setBusy(true);
    try {
      const patch: UpdateDocumentRequest =
        draftLinkMode === "__auto__"
          ? { alignmentMode: "auto", linkedDocumentId: null, linkedDocumentIds: null }
          : draftLinkMode === "__multi__"
            ? {
                alignmentMode: "multi",
                linkedDocumentIds: draftMultiIds,
                linkedDocumentId: draftMultiIds.length === 1 ? draftMultiIds[0]! : null,
              }
            : draftLinkMode
              ? { alignmentMode: "single", linkedDocumentId: draftLinkMode, linkedDocumentIds: null }
              : { alignmentMode: "none", linkedDocumentId: null, linkedDocumentIds: null };
      const ok = await onUpdateDocument(document.id, patch);
      if (ok) setLinking(false);
    } finally {
      setBusy(false);
    }
  }

  async function confirmDelete(): Promise<void> {
    if (!onDeleteDocument || busy) return;
    setBusy(true);
    try {
      await onDeleteDocument(document.id);
      setConfirmingDelete(false);
    } finally {
      setBusy(false);
    }
  }

  return (
    <li
      className={`document-row${activePreview ? " active-preview" : ""}${
        scoped ? " scoped" : ""
      }`}
    >
      <div className="document-main">
        {onToggleScope && (
          <button
            type="button"
            role="checkbox"
            aria-checked={scoped}
            aria-label={`聚焦提问范围：${document.title}`}
            title={scoped ? "已锁定在提问范围内（点击取消）" : "勾选以限定仅问此资料"}
            className={`doc-scope-check${scoped ? " checked" : ""}`}
            onClick={() => onToggleScope(document.id)}
          >
            {scoped && <CheckIcon size={10} />}
          </button>
        )}
        {onPreview ? (
          <button
            type="button"
            className="document-title-btn"
            onClick={() => onPreview(document)}
            title={`点击在右侧预览《${document.title}》`}
          >
            <FileTextIcon
              size={13}
              className={`document-icon${isTranscript ? " document-icon-transcript" : ""}`}
            />
            <span className="document-title">{document.title}</span>
          </button>
        ) : (
          <span className="document-title-wrap">
            <FileTextIcon
              size={13}
              className={`document-icon${isTranscript ? " document-icon-transcript" : ""}`}
            />
            <span className="document-title" title={document.title}>
              {document.title}
            </span>
          </span>
        )}
        {isReady ? (
          document.kind === "pdf" && document.pageCount ? (
            <span className="document-page-meta">{document.pageCount}p</span>
          ) : null
        ) : isFailed ? (
          <span className="status-indicator status-indicator-failed">
            <span className="status-dot status-dot-failed" aria-hidden="true" />
            <span>{STATUS_LABEL[document.status]}</span>
          </span>
        ) : (
          <span className="status-indicator status-indicator-busy">
            <span className="status-dot status-dot-busy" aria-hidden="true" />
            <span>{STATUS_LABEL[document.status]}</span>
          </span>
        )}
      </div>

      {renaming && (
        <form
          className="inline-manage-form"
          onSubmit={(event) => void submitRename(event)}
        >
          <input
            value={draftTitle}
            onChange={(event) => setDraftTitle(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.preventDefault();
                setRenaming(false);
              }
            }}
            aria-label="文档标题"
            maxLength={200}
            autoFocus
            disabled={busy}
          />
          <button
            type="submit"
            className="session-action-btn"
            disabled={busy || !draftTitle.trim()}
          >
            保存
          </button>
          <button
            type="button"
            className="session-action-btn"
            onClick={() => setRenaming(false)}
            disabled={busy}
          >
            取消
          </button>
        </form>
      )}

      {linking && isTranscript && (
        <form
          className="inline-manage-form inline-link-form"
          onSubmit={(event) => void submitLink(event)}
        >
          <select
            aria-label="选择关联主课件 PDF"
            value={draftLinkMode}
            onChange={(event) => setDraftLinkMode(event.target.value)}
            disabled={busy}
          >
            <option value="">不关联课件（独立讲座）</option>
            <option value="__auto__">自动对齐课程全部课件</option>
            <option value="__multi__">指定多份课件…</option>
            {pdfDocuments.map((pdf) => (
              <option key={pdf.id} value={pdf.id}>
                {pdf.title}
              </option>
            ))}
          </select>
          {draftLinkMode === "__multi__" && (
            <div className="transcript-multi-list" role="group" aria-label="选择多份课件">
              {pdfDocuments.map((pdf) => {
                const checked = draftMultiIds.includes(pdf.id);
                return (
                  <label key={pdf.id} className="transcript-multi-option">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={busy}
                      onChange={() =>
                        setDraftMultiIds((prev) =>
                          prev.includes(pdf.id)
                            ? prev.filter((id) => id !== pdf.id)
                            : [...prev, pdf.id],
                        )
                      }
                    />
                    <span title={pdf.title}>{pdf.title}</span>
                  </label>
                );
              })}
            </div>
          )}
          <button
            type="submit"
            className="session-action-btn"
            disabled={busy || (draftLinkMode === "__multi__" && draftMultiIds.length === 0)}
          >
            {busy ? "提交中…" : "应用并对齐"}
          </button>
          <button
            type="button"
            className="session-action-btn"
            onClick={() => setLinking(false)}
            disabled={busy}
          >
            取消
          </button>
        </form>
      )}

      {confirmingDelete && (
        <div className="inline-confirm-bar" role="alertdialog" aria-label="确认删除文档">
          <span>删除《{document.title}》？</span>
          <div className="inline-confirm-actions">
            <button
              type="button"
              className="session-action-btn danger"
              disabled={busy}
              onClick={() => void confirmDelete()}
            >
              {busy ? "删除中…" : "确认删除"}
            </button>
            <button
              type="button"
              className="session-action-btn"
              disabled={busy}
              onClick={() => setConfirmingDelete(false)}
            >
              取消
            </button>
          </div>
        </div>
      )}

      <div className="document-meta">
        {(isTranscript || document.kind !== "pdf") && (
          <span
            className={isTranscript ? "document-kind-transcript" : undefined}
            title={kindMeta}
          >
            {kindMeta}
          </span>
        )}
        <div className="document-actions">
          {isFailed && (
            <button
              type="button"
              className="text-button"
              onClick={() => void retry()}
              disabled={busy}
            >
              {busy ? "重试中…" : "重试"}
            </button>
          )}
          {isReady && (
            <>
              {summaryStatus === "ready" &&
                (onPreview ? (
                  <button
                    type="button"
                    className="summary-badge summary-badge-btn"
                    onClick={() => onPreview(document, { openOutline: true })}
                    title="打开 W1 章节脉络与掌握度路径导览"
                  >
                    <ListTreeIcon size={11} />
                    <span>章节导览</span>
                  </button>
                ) : (
                  <span
                    className="summary-badge"
                    title="已构建 W1 章节内容概览，大纲提问时自动提供脉络导航"
                  >
                    已建概览
                  </span>
                ))}
              {(summaryStatus === "queued" || summaryStatus === "building") && (
                <span className="summary-badge summary-busy">概览生成中…</span>
              )}
              {summaryStatus === "failed" && onSummarize && (
                <button
                  type="button"
                  className="text-button summary-retry"
                  onClick={() => void triggerSummary()}
                  disabled={summarizing}
                  title={document.summaryError ?? "概览构建失败，点击重试"}
                >
                  {summarizing ? "提交中…" : "概览失败·重试"}
                </button>
              )}
              {summaryStatus === "none" && onSummarize && (
                <button
                  type="button"
                  className="text-button subtle"
                  onClick={() => void triggerSummary()}
                  disabled={summarizing}
                  title="为本文档按需构建 W1 章节内容概览"
                >
                  {summarizing ? "提交中…" : "生成概览"}
                </button>
              )}
              <button
                type="button"
                className="text-button subtle"
                onClick={() => void retry()}
                disabled={busy || !terminal}
                title="用当前文件重新构建索引"
              >
                {busy ? "重建中…" : "重建"}
              </button>
            </>
          )}
          {isTranscript && onUpdateDocument && (
            <button
              type="button"
              className="text-button subtle"
              onClick={() => {
                setDraftLinkMode(
                  document.alignmentMode === "auto"
                    ? "__auto__"
                    : document.alignmentMode === "multi"
                      ? "__multi__"
                      : (document.linkedDocumentId ?? ""),
                );
                setDraftMultiIds(
                  document.linkedDocumentIds ??
                    (document.linkedDocumentId ? [document.linkedDocumentId] : []),
                );
                setLinking((open) => !open);
                setRenaming(false);
                setConfirmingDelete(false);
              }}
              title="为课堂实录配置单课件、多课件或自动对齐全部课件"
            >
              <LinkIcon size={11} />
              <span>
                {document.linkedDocumentId ||
                document.alignmentMode === "auto" ||
                document.alignmentMode === "multi"
                  ? "改绑"
                  : "关联课件"}
              </span>
            </button>
          )}
          {onUpdateDocument && (
            <button
              type="button"
              className="doc-icon-action"
              aria-label={`重命名文档 ${document.title}`}
              title="重命名文档"
              onClick={() => {
                setDraftTitle(document.title);
                setRenaming((open) => !open);
                setLinking(false);
                setConfirmingDelete(false);
              }}
            >
              <PencilIcon size={11} />
            </button>
          )}
          {onDeleteDocument && (
            <button
              type="button"
              className="doc-icon-action danger"
              aria-label={`删除文档 ${document.title}`}
              title="删除文档"
              onClick={() => {
                setConfirmingDelete((open) => !open);
                setRenaming(false);
                setLinking(false);
              }}
            >
              <TrashIcon size={11} />
            </button>
          )}
        </div>
      </div>
      {isFailed && document.error && <p className="document-error">{document.error}</p>}
      {isReady && document.warning && (
        <p className="document-warning" title={document.warning}>
          {document.warning}
        </p>
      )}
    </li>
  );
}

export const Sidebar = memo(function Sidebar({
  courses,
  detail,
  sessions,
  selectedCourseId,
  selectedSessionId,
  loadingCourses,
  loadingCourse,
  uploading,
  uploadProgressLabel = null,
  activePreviewDocumentId = null,
  scopedDocumentIds = [],
  defaultDocsCollapsed,
  defaultDocsSortMode,
  openCreateCourseNonce = 0,
  onUnsupportedFiles,
  onSelectCourse,
  onSelectSession,
  onNewSession,
  onRenameSession,
  onDeleteSession,
  onCreateCourse,
  onUpdateCourse,
  onDeleteCourse,
  onUpload,
  onUploadBatch,
  onPreviewDocument,
  onToggleScopeDocument,
  onClearScope,
  onUpdateDocument,
  onDeleteDocument,
  onReindex,
  onReindexAllDocuments,
  onSummarize,
}: SidebarProps) {
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [editingCourse, setEditingCourse] = useState(false);
  const [confirmDeleteCourse, setConfirmDeleteCourse] = useState(false);
  const [courseEditName, setCourseEditName] = useState("");
  const [courseEditDesc, setCourseEditDesc] = useState("");
  const [courseBusy, setCourseBusy] = useState(false);
  const [reindexingAll, setReindexingAll] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [saving, setSaving] = useState(false);
  const [transcriptOpen, setTranscriptOpen] = useState(false);
  const [linkedPdfId, setLinkedPdfId] = useState("");
  const [uploadMultiPdfIds, setUploadMultiPdfIds] = useState<string[]>([]);
  const [pendingTranscriptFile, setPendingTranscriptFile] = useState<File | null>(null);
  const [recommendedPdfTitle, setRecommendedPdfTitle] = useState<string | null>(null);
  const [docsDragOver, setDocsDragOver] = useState(false);
  const [docsCollapsed, setDocsCollapsed] = useState<boolean>(() =>
    defaultDocsCollapsed !== undefined ? defaultDocsCollapsed : readStoredDocsCollapsed(),
  );
  const [docsSortMode, setDocsSortMode] = useState<DocumentSortMode>(() =>
    defaultDocsSortMode !== undefined ? defaultDocsSortMode : readStoredDocsSortMode(),
  );
  const switcherRef = useRef<HTMLDivElement>(null);

  const selectedCourse =
    courses.find((course) => course.id === selectedCourseId) ?? detail?.course ?? null;
  const documents = useMemo(() => detail?.documents ?? [], [detail?.documents]);
  const sortedDocuments = useMemo(
    () => sortCourseDocuments(documents, docsSortMode),
    [documents, docsSortMode],
  );
  const pdfDocuments = useMemo(
    () =>
      sortCourseDocuments(
        documents.filter((doc) => doc.kind === "pdf"),
        "name",
      ),
    [documents],
  );
  const titleById = useMemo(
    () => new Map(documents.map((doc) => [doc.id, doc.title])),
    [documents],
  );
  const scopedSet = useMemo(() => new Set(scopedDocumentIds), [scopedDocumentIds]);

  useEffect(() => {
    if (openCreateCourseNonce > 0) {
      setCreating(true);
      setEditingCourse(false);
      setConfirmDeleteCourse(false);
      setSwitcherOpen(false);
    }
  }, [openCreateCourseNonce]);

  useEffect(() => {
    setEditingCourse(false);
    setConfirmDeleteCourse(false);
    setTranscriptOpen(false);
    setPendingTranscriptFile(null);
    setRecommendedPdfTitle(null);
    setLinkedPdfId("");
    setUploadMultiPdfIds([]);
  }, [selectedCourseId]);

  useEffect(() => {
    if (!switcherOpen) return;
    function onPointerDown(event: MouseEvent): void {
      if (switcherRef.current && !switcherRef.current.contains(event.target as Node)) {
        setSwitcherOpen(false);
      }
    }
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") setSwitcherOpen(false);
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [switcherOpen]);

  async function submitCourse(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!name.trim() || saving) return;
    setSaving(true);
    const ok = await onCreateCourse(name, description);
    setSaving(false);
    if (ok) {
      setCreating(false);
      setSwitcherOpen(false);
      setName("");
      setDescription("");
    }
  }

  async function submitEditCourse(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!selectedCourse || !onUpdateCourse || !courseEditName.trim() || courseBusy) return;
    setCourseBusy(true);
    try {
      const ok = await onUpdateCourse(selectedCourse.id, {
        name: courseEditName.trim(),
        description: courseEditDesc.trim() ? courseEditDesc.trim() : null,
      });
      if (ok) setEditingCourse(false);
    } finally {
      setCourseBusy(false);
    }
  }

  async function handleConfirmDeleteCourse(): Promise<void> {
    if (!selectedCourse || !onDeleteCourse || courseBusy) return;
    setCourseBusy(true);
    try {
      await onDeleteCourse(selectedCourse.id);
      setConfirmDeleteCourse(false);
      setSwitcherOpen(false);
    } finally {
      setCourseBusy(false);
    }
  }

  async function handleReindexAll(): Promise<void> {
    if (!onReindexAllDocuments || reindexingAll || documents.length === 0) return;
    setReindexingAll(true);
    try {
      await onReindexAllDocuments();
    } finally {
      setReindexingAll(false);
    }
  }

  function handleSelectedFiles(fileList: FileList | readonly File[]): void {
    const allFiles = Array.from(fileList);
    if (allFiles.length === 0) return;
    const valid = filterUploadableDocuments(allFiles);
    const skippedCount = allFiles.length - valid.length;
    if (valid.length === 0) {
      onUnsupportedFiles?.("仅支持上传 PDF、Markdown 或 TXT 文件。");
      return;
    }
    if (skippedCount > 0) {
      onUnsupportedFiles?.(`已忽略 ${skippedCount} 个不支持的文件，仅上传 PDF、Markdown 或 TXT。`);
    }
    if (onUploadBatch) {
      void onUploadBatch(valid);
    } else if (valid[0]) {
      void onUpload(valid[0]);
    }
  }

  function handlePickTranscriptFile(file: File): void {
    setPendingTranscriptFile(file);
    const recommended = recommendLinkedPdf(file.name, pdfDocuments);
    if (recommended) {
      setLinkedPdfId(recommended.id);
      setRecommendedPdfTitle(recommended.title);
    } else {
      setRecommendedPdfTitle(null);
    }
  }

  async function submitTranscriptUpload(): Promise<void> {
    if (!pendingTranscriptFile || uploading) return;
    if (linkedPdfId === "__multi__" && uploadMultiPdfIds.length === 0) return;
    const file = pendingTranscriptFile;
    const options: UploadDocumentOptions =
      linkedPdfId === "__auto__"
        ? { kind: "transcript", alignmentMode: "auto" }
        : linkedPdfId === "__multi__"
          ? {
              kind: "transcript",
              alignmentMode: "multi",
              linkedDocumentIds: uploadMultiPdfIds,
            }
          : linkedPdfId
            ? { kind: "transcript", alignmentMode: "single", linkedDocumentId: linkedPdfId }
            : { kind: "transcript", alignmentMode: "none" };
    await onUpload(file, options);
    setPendingTranscriptFile(null);
    setRecommendedPdfTitle(null);
    setUploadMultiPdfIds([]);
    setTranscriptOpen(false);
  }

  function toggleDocsCollapsed(): void {
    setDocsCollapsed((prev) => {
      const next = !prev;
      writeStoredDocsCollapsed(next);
      return next;
    });
  }

  function toggleDocsSortMode(): void {
    setDocsSortMode((prev) => {
      const next: DocumentSortMode = prev === "name" ? "created" : "name";
      writeStoredDocsSortMode(next);
      return next;
    });
  }

  return (
    <aside className="panel sidebar" aria-label="课程与资料">
      <div className="course-switcher" ref={switcherRef}>
        {loadingCourses ? (
          <p className="muted">正在加载课程…</p>
        ) : courses.length === 0 ? (
          <div className="course-empty-cta">
            <p className="muted">还没有课程。先新建一门，再上传 PDF 或 Markdown 笔记。</p>
            <button
              type="button"
              className="primary-button"
              onClick={() => setCreating((value) => !value)}
            >
              <PlusIcon size={13} />
              <span>{creating ? "取消新建" : "新建课程"}</span>
            </button>
          </div>
        ) : (
          <>
            <button
              type="button"
              className="course-switcher-trigger"
              aria-haspopup="listbox"
              aria-expanded={switcherOpen}
              onClick={() => setSwitcherOpen((open) => !open)}
            >
              <span className="course-switcher-main">
                <BookOpenIcon size={14} className="document-icon" />
                <span
                  className="course-switcher-name"
                  title={selectedCourse?.name ?? "选择课程"}
                >
                  {selectedCourse?.name ?? "选择课程"}
                </span>
              </span>
              <ChevronsUpDownIcon size={13} className="course-switcher-chevron" />
            </button>

            <div
              className="course-switcher-menu"
              role="region"
              aria-label="切换课程"
              hidden={!switcherOpen}
            >
              <nav className="course-switcher-list" aria-label="课程列表">
                {courses.map((course) => {
                  const active = course.id === selectedCourseId;
                  return (
                    <button
                      key={course.id}
                      type="button"
                      className={`course-switcher-item${active ? " active" : ""}`}
                      aria-current={active ? "page" : undefined}
                      onClick={() => {
                        onSelectCourse(course.id);
                        setSwitcherOpen(false);
                      }}
                    >
                      <span className="course-switcher-item-body">
                        <span className="course-switcher-item-head">
                          <span className="course-switcher-item-name">{course.name}</span>
                        </span>
                        {course.description && (
                          <span className="course-switcher-item-desc">{course.description}</span>
                        )}
                      </span>
                      {active && <CheckIcon size={13} className="course-switcher-check" />}
                    </button>
                  );
                })}
              </nav>
              <div className="course-switcher-footer">
                <button
                  type="button"
                  className="course-switcher-new-btn"
                  onClick={() => {
                    setCreating(true);
                    setEditingCourse(false);
                    setConfirmDeleteCourse(false);
                    setSwitcherOpen(false);
                  }}
                >
                  <PlusIcon size={13} />
                  <span>新建课程</span>
                </button>
                {selectedCourse && (onUpdateCourse || onDeleteCourse || onReindexAllDocuments) && (
                  <div className="course-manage-bar">
                    {onUpdateCourse && (
                      <button
                        type="button"
                        className="course-manage-btn"
                        onClick={() => {
                          setCourseEditName(selectedCourse.name);
                          setCourseEditDesc(selectedCourse.description ?? "");
                          setEditingCourse(true);
                          setCreating(false);
                          setConfirmDeleteCourse(false);
                          setSwitcherOpen(false);
                        }}
                      >
                        <PencilIcon size={11} />
                        <span>编辑</span>
                      </button>
                    )}
                    {onReindexAllDocuments && documents.length > 0 && (
                      <button
                        type="button"
                        className="course-manage-btn"
                        disabled={reindexingAll}
                        onClick={() => {
                          setSwitcherOpen(false);
                          void handleReindexAll();
                        }}
                      >
                        <RefreshCwIcon size={11} />
                        <span>{reindexingAll ? "重建中…" : "全部重建"}</span>
                      </button>
                    )}
                    {onDeleteCourse && (
                      <button
                        type="button"
                        className="course-manage-btn danger"
                        onClick={() => {
                          setConfirmDeleteCourse(true);
                          setEditingCourse(false);
                          setCreating(false);
                          setSwitcherOpen(false);
                        }}
                      >
                        <TrashIcon size={11} />
                        <span>删除</span>
                      </button>
                    )}
                  </div>
                )}
              </div>
            </div>
          </>
        )}

        {editingCourse && selectedCourse && (
          <form className="course-form" onSubmit={(event) => void submitEditCourse(event)}>
            <div className="course-form-head">
              <span>编辑课程信息</span>
              <button
                type="button"
                className="text-button subtle"
                onClick={() => setEditingCourse(false)}
                disabled={courseBusy}
              >
                取消
              </button>
            </div>
            <label>
              <span>名称</span>
              <input
                value={courseEditName}
                onChange={(event) => setCourseEditName(event.target.value)}
                maxLength={200}
                required
                disabled={courseBusy}
              />
            </label>
            <label>
              <span>简介（留空可清除）</span>
              <input
                value={courseEditDesc}
                onChange={(event) => setCourseEditDesc(event.target.value)}
                maxLength={2000}
                disabled={courseBusy}
              />
            </label>
            <button
              type="submit"
              className="primary-button"
              disabled={courseBusy || !courseEditName.trim()}
            >
              {courseBusy ? "保存中…" : "保存修改"}
            </button>
          </form>
        )}

        {confirmDeleteCourse && selectedCourse && (
          <div className="inline-confirm-card" role="alertdialog" aria-label="确认删除课程">
            <p>
              确定删除<strong>《{selectedCourse.name}》</strong>及其全部资料与对话？此操作不可恢复。
            </p>
            <div className="inline-confirm-actions">
              <button
                type="button"
                className="session-action-btn danger"
                disabled={courseBusy}
                onClick={() => void handleConfirmDeleteCourse()}
              >
                {courseBusy ? "删除中…" : "确认删除"}
              </button>
              <button
                type="button"
                className="session-action-btn"
                disabled={courseBusy}
                onClick={() => setConfirmDeleteCourse(false)}
              >
                取消
              </button>
            </div>
          </div>
        )}

        {creating && (
          <form className="course-form" onSubmit={(event) => void submitCourse(event)}>
            <div className="course-form-head">
              <span>新建课程</span>
              <button
                type="button"
                className="text-button subtle"
                onClick={() => setCreating(false)}
                disabled={saving}
              >
                取消
              </button>
            </div>
            <label>
              <span>课程名称</span>
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="例如：机器学习"
                maxLength={200}
                required
              />
            </label>
            <label>
              <span>简介（可选）</span>
              <input
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="一句话说明课程范围"
                maxLength={2000}
              />
            </label>
            <button type="submit" className="primary-button" disabled={saving || !name.trim()}>
              {saving ? "创建中…" : "创建课程"}
            </button>
          </form>
        )}
      </div>

      {selectedCourseId && (
        <>
          <div
            className={`documents-dropzone${docsDragOver ? " drag-over" : ""}`}
            onDragOver={(event) => {
              if (uploading) return;
              if (event.dataTransfer?.types?.includes("Files")) {
                event.preventDefault();
                setDocsDragOver(true);
              }
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setDocsDragOver(false);
              }
            }}
            onDrop={(event) => {
              setDocsDragOver(false);
              if (uploading) return;
              const dropped = event.dataTransfer?.files;
              if (dropped && dropped.length > 0) {
                event.preventDefault();
                handleSelectedFiles(dropped);
              }
            }}
          >
            <div className="section-heading section-heading-first">
              <h3 className="heading-with-icon">
                <button
                  type="button"
                  className="section-collapse-btn"
                  aria-expanded={!docsCollapsed}
                  aria-label={docsCollapsed ? "展开课程资料" : "折叠课程资料"}
                  title={docsCollapsed ? "展开课程资料列表" : "折叠课程资料列表以扩大对话列表空间"}
                  onClick={toggleDocsCollapsed}
                >
                  {docsCollapsed ? <ChevronRightIcon size={12} /> : <ChevronDownIcon size={12} />}
                  <FileTextIcon size={13} />
                  <span>课程资料</span>
                  {documents.length > 0 && <span className="section-count">{documents.length}</span>}
                </button>
              </h3>
              <div className="upload-action-group">
                {!docsCollapsed && documents.length > 1 && (
                  <button
                    type="button"
                    className="text-button subtle docs-sort-btn"
                    title={
                      docsSortMode === "name"
                        ? "当前按名称自然排序（点击切回按上传时间）"
                        : "当前按上传时间排序（点击切回按名称自然排序）"
                    }
                    onClick={toggleDocsSortMode}
                  >
                    {docsSortMode === "name" ? "名称" : "时间"}
                  </button>
                )}
                <button
                  type="button"
                  className="text-button subtle"
                  onClick={() => setTranscriptOpen((open) => !open)}
                  aria-expanded={transcriptOpen}
                >
                  {transcriptOpen ? "收起实录" : "+ 课堂实录"}
                </button>
                <label
                  className={`upload-button${uploading ? " disabled" : ""}`}
                  title="支持多选或直接拖拽 PDF / Markdown / TXT 至资料区批量上传"
                >
                  <UploadIcon size={12} />
                  <span>
                    {uploading
                      ? uploadProgressLabel
                        ? `上传 ${uploadProgressLabel}`
                        : "上传中…"
                      : "上传"}
                  </span>
                  <input
                    type="file"
                    multiple
                    accept=".pdf,.md,.markdown,.txt"
                    disabled={uploading}
                    onChange={(event) => {
                      const files = event.target.files;
                      if (files && files.length > 0) {
                        handleSelectedFiles(files);
                      }
                      event.target.value = "";
                    }}
                  />
                </label>
              </div>
            </div>

            {scopedDocumentIds.length > 0 && (
              <div className="sidebar-scope-bar">
                <span>已聚焦 {scopedDocumentIds.length} 份资料</span>
                {onClearScope && (
                  <button type="button" className="text-button subtle" onClick={onClearScope}>
                    清除范围
                  </button>
                )}
              </div>
            )}

            {docsDragOver && (
              <div className="dropzone-hint" role="status">
                松开鼠标批量上传资料至当前课程
              </div>
            )}

            {transcriptOpen && (
              <div className="transcript-upload-box" role="region" aria-label="上传课堂实录">
                <label className={`upload-button transcript-upload-btn${uploading ? " disabled" : ""}`}>
                  <UploadIcon size={12} />
                  <span>
                    {pendingTranscriptFile
                      ? `已选：${pendingTranscriptFile.name}`
                      : "选择实录文件（.txt / .md / .srt / .vtt）"}
                  </span>
                  <input
                    type="file"
                    accept=".txt,.md,.markdown,.srt,.vtt"
                    disabled={uploading}
                    onChange={(event) => {
                      const file = event.target.files?.[0];
                      event.target.value = "";
                      if (file) handlePickTranscriptFile(file);
                    }}
                  />
                </label>
                <label className="transcript-link-field">
                  <span>对齐课件（可选）</span>
                  <select
                    value={linkedPdfId}
                    onChange={(event) => {
                      setLinkedPdfId(event.target.value);
                      setRecommendedPdfTitle(null);
                    }}
                    disabled={uploading}
                  >
                    <option value="">不关联课件（独立讲座）</option>
                    <option value="__auto__">自动对齐课程全部课件</option>
                    <option value="__multi__">指定多份课件…</option>
                    {pdfDocuments.map((pdf) => (
                      <option key={pdf.id} value={pdf.id}>
                        {pdf.title}
                      </option>
                    ))}
                  </select>
                </label>
                {linkedPdfId === "__multi__" && (
                  <div className="transcript-multi-list" role="group" aria-label="选择多份关联课件">
                    {pdfDocuments.map((pdf) => {
                      const checked = uploadMultiPdfIds.includes(pdf.id);
                      return (
                        <label key={pdf.id} className="transcript-multi-option">
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={uploading}
                            onChange={() =>
                              setUploadMultiPdfIds((prev) =>
                                prev.includes(pdf.id)
                                  ? prev.filter((id) => id !== pdf.id)
                                  : [...prev, pdf.id],
                              )
                            }
                          />
                          <span title={pdf.title}>{pdf.title}</span>
                        </label>
                      );
                    })}
                  </div>
                )}
                {recommendedPdfTitle && (
                  <p className="transcript-recommend-hint">
                    已按文件名自动推荐关联《{recommendedPdfTitle}》
                  </p>
                )}
                {pendingTranscriptFile && (
                  <button
                    type="button"
                    className="primary-button transcript-submit-btn"
                    disabled={uploading || (linkedPdfId === "__multi__" && uploadMultiPdfIds.length === 0)}
                    onClick={() => void submitTranscriptUpload()}
                  >
                    {uploading ? "上传中…" : "确认上传课堂实录"}
                  </button>
                )}
              </div>
            )}
            {!docsCollapsed &&
              (loadingCourse ? (
                <p className="muted">正在加载资料…</p>
              ) : sortedDocuments.length > 0 ? (
                <ul className="document-list">
                  {sortedDocuments.map((document) => (
                    <DocumentRow
                      key={document.id}
                      document={document}
                      titleById={titleById}
                      pdfDocuments={pdfDocuments}
                      activePreview={document.id === activePreviewDocumentId}
                      scoped={scopedSet.has(document.id)}
                      onPreview={onPreviewDocument}
                      onToggleScope={onToggleScopeDocument}
                      onUpdateDocument={onUpdateDocument}
                      onDeleteDocument={onDeleteDocument}
                      onReindex={onReindex}
                      onSummarize={onSummarize}
                    />
                  ))}
                </ul>
              ) : (
                <p className="muted">点击上传或将 PDF / Markdown 拖拽到此区即可开始提问。</p>
              ))}
          </div>

          <div className="section-heading">
            <h3 className="heading-with-icon">
              <MessageSquareIcon size={13} />
              <span>学习对话</span>
              {sessions.length > 0 && <span className="section-count">{sessions.length}</span>}
            </h3>
            <button type="button" className="text-button" onClick={onNewSession}>
              + 新对话
            </button>
          </div>
          {sessions.length === 0 ? (
            <p className="muted">还没有对话，直接开始提问即可。</p>
          ) : (
            <ul className="session-list">
              {sessions.map((session) => (
                <SessionRow
                  key={session.id}
                  session={session}
                  active={session.id === selectedSessionId}
                  onSelect={onSelectSession}
                  onRename={onRenameSession}
                  onDelete={onDeleteSession}
                />
              ))}
            </ul>
          )}
        </>
      )}
    </aside>
  );
});
