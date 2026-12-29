import { useEffect, useMemo, useRef, useState } from "react";

import type { Concept, Course, Document, Session } from "@study-agent/shared";

import {
  BookOpenIcon,
  FileTextIcon,
  MessageSquareIcon,
  SearchIcon,
  SparkClockIcon,
  XIcon,
} from "./Icons";
import { useDialogFocusTrap } from "./ui/ModalDialog";

export type CommandPaletteItem =
  | { kind: "course"; id: string; title: string; subtitle?: string; course: Course }
  | { kind: "document"; id: string; title: string; subtitle?: string; document: Document }
  | { kind: "session"; id: string; title: string; subtitle?: string; session: Session }
  | { kind: "concept"; id: string; title: string; subtitle?: string; concept: Concept };

export interface CommandPaletteFilterInput {
  courses: readonly Course[];
  documents: readonly Document[];
  sessions: readonly Session[];
  concepts: readonly Concept[];
}

/**
 * 课程内快速搜索跳转过滤（Ctrl/Cmd + K，P1.5 Stage 5 / ADR-027）：
 * 按文档、概念、对话、课程优先级匹配标题与描述，最多返回 24 条高相关项。
 */
export function filterCommandPaletteItems(
  query: string,
  input: CommandPaletteFilterInput,
  limit = 24,
): CommandPaletteItem[] {
  const q = query.trim().toLowerCase();
  const matches = (value: string | null | undefined): boolean => {
    if (!q) return true;
    return Boolean(value && value.toLowerCase().includes(q));
  };

  const items: CommandPaletteItem[] = [];

  for (const doc of input.documents) {
    if (matches(doc.title)) {
      items.push({
        kind: "document",
        id: `doc:${doc.id}`,
        title: doc.title,
        subtitle:
          doc.kind === "transcript"
            ? "课堂实录 · 打开原文"
            : doc.pageCount
              ? `课件 · ${doc.pageCount} 页`
              : "课程资料 · 打开原文",
        document: doc,
      });
    }
  }

  for (const concept of input.concepts) {
    if (matches(concept.title) || matches(concept.description)) {
      const pageHint =
        concept.documentTitle && concept.pageStart
          ? `${concept.documentTitle} p.${concept.pageStart}`
          : "进入教练抽查";
      items.push({
        kind: "concept",
        id: `concept:${concept.id}`,
        title: concept.title,
        subtitle: `复习概念 · ${pageHint}`,
        concept,
      });
    }
  }

  for (const session of input.sessions) {
    const label = session.title?.trim() || "未命名对话";
    if (matches(label)) {
      items.push({
        kind: "session",
        id: `session:${session.id}`,
        title: label,
        subtitle: "历史对话",
        session,
      });
    }
  }

  for (const course of input.courses) {
    if (matches(course.name) || matches(course.description)) {
      items.push({
        kind: "course",
        id: `course:${course.id}`,
        title: course.name,
        subtitle: "课程",
        course,
      });
    }
  }

  return items.slice(0, limit);
}

const ITEM_GROUP_LABEL: Record<CommandPaletteItem["kind"], string> = {
  document: "课件资料",
  concept: "复习概念",
  session: "历史对话",
  course: "切换课程",
};

export interface CommandPaletteProps {
  open: boolean;
  courses: readonly Course[];
  documents: readonly Document[];
  sessions: readonly Session[];
  concepts: readonly Concept[];
  onClose: () => void;
  onSelectCourse: (courseId: string) => void;
  onSelectDocument: (document: Document) => void;
  onSelectSession: (sessionId: string) => void;
  onSelectConcept: (concept: Concept) => void;
}

export function CommandPalette({
  open,
  courses,
  documents,
  sessions,
  concepts,
  onClose,
  onSelectCourse,
  onSelectDocument,
  onSelectSession,
  onSelectConcept,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogFocusTrap(open, dialogRef, onClose);

  const items = useMemo(
    () => filterCommandPaletteItems(query, { courses, documents, sessions, concepts }),
    [query, courses, documents, sessions, concepts],
  );

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIndex(0);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [open]);

  useEffect(() => {
    if (activeIndex >= items.length) {
      setActiveIndex(Math.max(0, items.length - 1));
    }
  }, [items.length, activeIndex]);

  if (!open) return null;

  function triggerItem(item: CommandPaletteItem): void {
    onClose();
    switch (item.kind) {
      case "course":
        onSelectCourse(item.course.id);
        break;
      case "document":
        onSelectDocument(item.document);
        break;
      case "session":
        onSelectSession(item.session.id);
        break;
      case "concept":
        onSelectConcept(item.concept);
        break;
    }
  }

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="快速搜索与跳转"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        className="command-palette"
        tabIndex={-1}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            onClose();
            return;
          }
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setActiveIndex((idx) => (items.length === 0 ? 0 : (idx + 1) % items.length));
            return;
          }
          if (event.key === "ArrowUp") {
            event.preventDefault();
            setActiveIndex((idx) =>
              items.length === 0 ? 0 : (idx - 1 + items.length) % items.length,
            );
            return;
          }
          if (event.key === "Enter" && items[activeIndex]) {
            event.preventDefault();
            triggerItem(items[activeIndex]!);
          }
        }}
      >
        <div className="command-palette-input-row">
          <SearchIcon size={15} className="command-palette-search-icon" />
          <input
            ref={inputRef}
            type="text"
            className="command-palette-input"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
            placeholder="搜索课程、课件资料、历史对话或复习概念…"
            aria-label="快速搜索关键词"
          />
          <button
            type="button"
            className="icon-button"
            aria-label="关闭快速搜索"
            onClick={onClose}
          >
            <XIcon size={13} />
          </button>
        </div>
        <div className="command-palette-list" role="listbox" aria-label="匹配结果">
          {items.length === 0 ? (
            <p className="muted command-palette-empty">未找到匹配的资料、对话或概念。</p>
          ) : (
            items.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                role="option"
                aria-selected={idx === activeIndex}
                className={`command-palette-item${idx === activeIndex ? " active" : ""}`}
                onMouseEnter={() => setActiveIndex(idx)}
                onClick={() => triggerItem(item)}
              >
                <span className="command-palette-item-icon" aria-hidden="true">
                  {item.kind === "document" ? (
                    <FileTextIcon size={14} />
                  ) : item.kind === "concept" ? (
                    <SparkClockIcon size={14} />
                  ) : item.kind === "session" ? (
                    <MessageSquareIcon size={14} />
                  ) : (
                    <BookOpenIcon size={14} />
                  )}
                </span>
                <span className="command-palette-item-body">
                  <span className="command-palette-item-title">{item.title}</span>
                  {item.subtitle && (
                    <span className="command-palette-item-sub">{item.subtitle}</span>
                  )}
                </span>
                <span className="command-palette-item-kind">{ITEM_GROUP_LABEL[item.kind]}</span>
              </button>
            ))
          )}
        </div>
        <div className="command-palette-footer">
          <span>↑↓ 选择 · Enter 跳转 · Esc 关闭</span>
          <span>Ctrl/Cmd + K</span>
        </div>
      </div>
    </div>
  );
}
