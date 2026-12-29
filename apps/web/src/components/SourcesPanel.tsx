import { memo, useEffect, useState } from "react";

import type {
  ChunkHit,
  Concept,
  Document,
  DocumentKind,
  DocumentSummaryNode,
  NoteFileResponse,
  NoteSyncResponse,
  StudyPlanTask,
} from "@study-agent/shared";
import type { PDFDocumentProxy } from "pdfjs-dist";

import type { PdfDocumentCache } from "../api/pdf-cache";
import type { PreviewTarget, ReviewSubView, RightPanelTab, TranscriptPreviewExcerpt } from "../types";
import { formatTimeRangeLabel } from "./ChatPanel";
import { DocumentPreviewPanel } from "./DocumentPreviewPanel";
import { FileTextIcon, LayersIcon, NotebookPenIcon, SparkClockIcon } from "./Icons";
import { NotesPanel } from "./NotesPanel";
import { ReviewPanel } from "./ReviewPanel";

/**
 * 优雅按句界/词界截断检索片段摘要并补省略号，避免英文单词腰斩（I-27 / ADR-026）。
 */
export function formatSourceSnippet(
  text: string,
  maxChars = 240,
): { text: string; truncated: boolean } {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return { text: trimmed, truncated: false };
  }
  const window = trimmed.slice(0, maxChars);
  // 优先吸附句末标点（位于后半段），其次空白词界
  const minSnap = Math.floor(maxChars * 0.55);
  let cut = -1;
  for (let i = window.length - 1; i >= minSnap; i -= 1) {
    if (/[。！？；.!?\n]/u.test(window[i]!)) {
      cut = i + 1;
      break;
    }
  }
  if (cut < 0) {
    for (let i = window.length - 1; i >= minSnap; i -= 1) {
      if (/\s/u.test(window[i]!)) {
        cut = i;
        break;
      }
    }
  }
  const head = (cut > 0 ? window.slice(0, cut) : window).trimEnd();
  return { text: `${head}…`, truncated: true };
}

function rangeLabel(hit: ChunkHit): string {
  if (hit.sourceKind === "transcript") {
    const time = formatTimeRangeLabel(hit.timeStartSec, hit.timeEndSec);
    if (hit.alignedDocumentId) {
      const page =
        hit.pageStart === hit.pageEnd
          ? `p.${hit.pageStart}`
          : `p.${hit.pageStart}–${hit.pageEnd}`;
      return time ? `→ 对应课件 ${page} · ${time}` : `→ 对应课件 ${page}`;
    }
    return time || "课堂实录";
  }
  return hit.pageStart === hit.pageEnd
    ? `p.${hit.pageStart}`
    : `p.${hit.pageStart}–${hit.pageEnd}`;
}

export interface SourcesPanelProps {
  sources: ChunkHit[];
  active: boolean;
  activeTab?: RightPanelTab;
  onTabChange?: (tab: RightPanelTab) => void;
  previewTarget?: PreviewTarget | null;
  documents?: readonly Document[];
  concepts?: readonly Concept[];
  pdfCache?: PdfDocumentCache<PDFDocumentProxy>;
  onOpenSource?: (hit: ChunkHit) => void;
  onOpenTranscript?: (excerpt: TranscriptPreviewExcerpt) => void;
  onAskPage?: (payload: {
    documentId: string;
    documentTitle: string;
    page: number;
    kind?: DocumentKind;
    mode: "chat" | "coach";
  }) => void;
  onAskSelection?: (payload: {
    documentId: string;
    documentTitle: string;
    page: number;
    kind?: DocumentKind;
    selectedText: string;
    action: "explain" | "followup";
  }) => void;
  onAskSection?: (payload: {
    documentId: string;
    documentTitle: string;
    section: DocumentSummaryNode;
    action: "guide" | "coach";
  }) => void;
  onEnhanceVisionPage?: (documentId: string, page: number) => Promise<void>;
  /** P1-3.4：笔记工作区联动参数。 */
  courseId?: string | null;
  courseName?: string | null;
  scopedDocumentIds?: readonly string[];
  notesRefreshNonce?: number;
  onNotesSynced?: (result: NoteSyncResponse) => void;
  onActiveNoteFileChange?: (file: NoteFileResponse | null) => void;
  /** P1.5 Stage 5：历史依据回显提示标签（如“历史消息依据”）。 */
  sourcesContextLabel?: string | null;
  /** P1-4.4：复习与掌握联动参数。 */
  reviewRefreshNonce?: number;
  dueReviewCount?: number;
  activeConceptId?: string | null;
  onStartCoachReview?: (concept: Concept) => void;
  onOpenConceptSource?: (concept: Concept) => void;
  onOpenPlanTask?: (task: StudyPlanTask) => void;
  onOpenSession?: (sessionId: string) => void;
  onOpenDocumentPage?: (documentId: string, documentTitle: string, page: number) => void;
  onPlanMutated?: () => void;
  requestedReviewSubView?: { view: ReviewSubView; nonce: number } | null;
  onReviewNotice?: (message: string) => void;
  onDueCountChange?: (dueCount: number) => void;
}

export const SourcesPanel = memo(function SourcesPanel({
  sources,
  active,
  activeTab = "sources",
  onTabChange,
  previewTarget = null,
  documents,
  concepts = [],
  pdfCache,
  onOpenSource,
  onOpenTranscript,
  onAskPage,
  onAskSelection,
  onAskSection,
  onEnhanceVisionPage,
  courseId = null,
  courseName = null,
  scopedDocumentIds,
  notesRefreshNonce = 0,
  onNotesSynced,
  onActiveNoteFileChange,
  sourcesContextLabel = null,
  reviewRefreshNonce = 0,
  dueReviewCount = 0,
  activeConceptId = null,
  onStartCoachReview,
  onOpenConceptSource,
  onOpenPlanTask,
  onOpenSession,
  onOpenDocumentPage,
  onPlanMutated,
  requestedReviewSubView = null,
  onReviewNotice,
  onDueCountChange,
}: SourcesPanelProps) {
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [visitedTabs, setVisitedTabs] = useState<ReadonlySet<RightPanelTab>>(
    () => new Set([activeTab]),
  );

  useEffect(() => {
    setVisitedTabs((prev) => {
      if (prev.has(activeTab)) return prev;
      const next = new Set(prev);
      next.add(activeTab);
      return next;
    });
  }, [activeTab]);

  useEffect(() => {
    setVisitedTabs(new Set([activeTab]));
    // 仅在切换课程时重置已挂载标签集合，避免携带旧课状态
  }, [courseId]);

  const showPreview = activeTab === "preview" && pdfCache !== undefined;
  const showNotes = activeTab === "notes";
  const showReview = activeTab === "review";
  const showSources = !showPreview && !showNotes && !showReview;

  const mountReview = showReview || visitedTabs.has("review");
  const mountNotes = showNotes || visitedTabs.has("notes");
  const mountPreview = (showPreview || visitedTabs.has("preview")) && pdfCache !== undefined;
  const mountSources = showSources || visitedTabs.has("sources");

  function toggleExpand(cardKey: string): void {
    setExpandedKeys((previous) => {
      const next = new Set(previous);
      if (next.has(cardKey)) next.delete(cardKey);
      else next.add(cardKey);
      return next;
    });
  }

  return (
    <aside
      className={`panel sources-panel${showPreview || showNotes || showReview ? " sources-panel-preview" : ""}`}
      aria-label={
        showReview ? "复习与掌握" : showNotes ? "笔记工作区" : showPreview ? "原文预览" : "检索依据"
      }
    >
      <div className="right-panel-tabs" role="tablist" aria-label="右侧辅助视图">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "sources"}
          aria-label="检索依据"
          title="检索依据"
          className={`right-tab${activeTab === "sources" ? " active" : ""}`}
          onClick={() => onTabChange?.("sources")}
        >
          <LayersIcon size={13} />
          <span>依据</span>
          {sources.length > 0 && <span className="count-badge">{sources.length}</span>}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "preview"}
          aria-label="原文预览"
          title="原文预览"
          className={`right-tab${activeTab === "preview" ? " active" : ""}`}
          onClick={() => onTabChange?.("preview")}
        >
          <FileTextIcon size={13} />
          <span>原文</span>
          {previewTarget && <span className="preview-active-dot" aria-hidden="true" />}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "notes"}
          aria-label="笔记工作区"
          title="笔记工作区"
          className={`right-tab${activeTab === "notes" ? " active" : ""}`}
          onClick={() => onTabChange?.("notes")}
        >
          <NotebookPenIcon size={13} />
          <span>笔记</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === "review"}
          aria-label="复习与掌握"
          title="复习与掌握"
          className={`right-tab${activeTab === "review" ? " active" : ""}`}
          onClick={() => onTabChange?.("review")}
        >
          <SparkClockIcon size={13} />
          <span>复习</span>
          {dueReviewCount > 0 && <span className="count-badge">{dueReviewCount}</span>}
        </button>
      </div>

      {mountReview && (
        <div className="right-tab-pane" hidden={!showReview}>
          <ReviewPanel
            courseId={courseId}
            courseName={courseName}
            refreshNonce={reviewRefreshNonce}
            activeConceptId={activeConceptId}
            streaming={active}
            onStartCoachReview={onStartCoachReview}
            onOpenConceptSource={onOpenConceptSource}
            onOpenPlanTask={onOpenPlanTask}
            onOpenSession={onOpenSession}
            onOpenDocumentPage={onOpenDocumentPage}
            onPlanMutated={onPlanMutated}
            requestedSubView={requestedReviewSubView}
            onNotice={onReviewNotice}
            onDueCountChange={onDueCountChange}
          />
        </div>
      )}
      {mountNotes && (
        <div className="right-tab-pane" hidden={!showNotes}>
          <NotesPanel
            courseId={courseId}
            courseName={courseName}
            scopedDocumentIds={scopedDocumentIds}
            refreshNonce={notesRefreshNonce}
            onNotesSynced={onNotesSynced}
            onActiveFileChange={onActiveNoteFileChange}
          />
        </div>
      )}
      {mountPreview && (
        <div className="right-tab-pane" hidden={!showPreview}>
          <DocumentPreviewPanel
            target={previewTarget}
            documents={documents}
            concepts={concepts}
            pdfCache={pdfCache}
            onOpenTranscript={onOpenTranscript}
            onAskPage={onAskPage}
            onAskSelection={onAskSelection}
            onAskSection={onAskSection}
            onEnhanceVisionPage={onEnhanceVisionPage}
          />
        </div>
      )}
      {mountSources && (
        <div className="right-tab-pane" hidden={!showSources}>
          <div className="sources-body">
          {sources.length === 0 ? (
            <div className="empty-sources">
              <div className="empty-state-icon empty-state-icon-sm" aria-hidden="true">
                <LayersIcon size={18} />
              </div>
              <p className="muted">
                {active ? "正在检索候选片段…" : "提问后，这里会列出本次回答依据的原文片段。"}
              </p>
            </div>
          ) : (
            <>
              {sourcesContextLabel && (
                <div className="sources-context-banner" role="status">
                  {sourcesContextLabel}
                </div>
              )}
              <ol className="source-list">
              {sources.map((hit, index) => {
                const cardKey = `${hit.chunkId}-${index}`;
                const isTranscript = hit.sourceKind === "transcript";
                const isAlignedTranscript = isTranscript && Boolean(hit.alignedDocumentId);
                const href = isAlignedTranscript
                  ? `/api/documents/${encodeURIComponent(hit.alignedDocumentId!)}/file#page=${hit.pageStart}`
                  : isTranscript
                    ? `/api/documents/${encodeURIComponent(hit.documentId)}/file`
                    : `/api/documents/${encodeURIComponent(hit.documentId)}/file#page=${hit.pageStart}`;
                const snippet = formatSourceSnippet(hit.text, 240);
                const expanded = expandedKeys.has(cardKey);
                return (
                  <li key={cardKey} className="source-card">
                    <div className="source-head">
                      <span className="source-index">{index + 1}</span>
                      {isTranscript && <span className="source-badge-transcript">课堂实录</span>}
                      <a
                        className="source-title"
                        href={href}
                        target="_blank"
                        rel="noreferrer"
                        title={
                          isAlignedTranscript
                            ? "打开对应主课件页并查看讲稿摘录"
                            : "在右侧预览原文"
                        }
                        onClick={(event) => {
                          if (
                            onOpenSource &&
                            !event.metaKey &&
                            !event.ctrlKey &&
                            !event.shiftKey &&
                            !event.altKey &&
                            event.button === 0
                          ) {
                            event.preventDefault();
                            onOpenSource(hit);
                          }
                        }}
                      >
                        {hit.documentTitle}
                      </a>
                      <span className="source-page">{rangeLabel(hit)}</span>
                    </div>
                    {hit.sectionPath && <p className="source-section">{hit.sectionPath}</p>}
                    <p className="source-snippet">
                      {expanded ? hit.text.trim() : snippet.text}
                    </p>
                    <div className="source-footer">
                      <span className="source-match">{hit.matchedBy.toUpperCase()}</span>
                      <div className="source-footer-actions">
                        {snippet.truncated && (
                          <button
                            type="button"
                            className="text-button subtle"
                            aria-expanded={expanded}
                            onClick={() => toggleExpand(cardKey)}
                          >
                            {expanded ? "收起" : "展开"}
                          </button>
                        )}
                        {onOpenSource && (
                          <button
                            type="button"
                            className="source-preview-btn"
                            onClick={() => onOpenSource(hit)}
                          >
                            {isAlignedTranscript ? "查看对应课件" : "预览原文"}
                          </button>
                        )}
                      </div>
                    </div>
                  </li>
                );
              })}
              </ol>
            </>
          )}
          </div>
        </div>
      )}
    </aside>
  );
});
