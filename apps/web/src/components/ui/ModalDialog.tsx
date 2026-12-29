import { useEffect, useRef, type ReactNode, type RefObject } from "react";

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

/**
 * 弹窗焦点管理与 Escape 关闭 Hook（WCAG 2.2 Modal Dialog Focus）：
 * - 打开时记录触发元素并将焦点移入弹窗；
 * - 拦截 Tab / Shift+Tab 防止焦点逸出背景页面；
 * - 按 Escape 键关闭弹窗；
 * - 关闭时将焦点归还给原触发元素；
 * - 仅在 useEffect 内访问 DOM，100% 兼容 Node SSR 单元测试。
 */
export function useDialogFocusTrap(
  open: boolean,
  dialogRef: RefObject<HTMLElement | null>,
  onClose: () => void,
): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open || typeof document === "undefined") return;
    const opener = document.activeElement as HTMLElement | null;
    const container = dialogRef.current;

    const getFocusables = (): HTMLElement[] => {
      if (!container) return [];
      return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
        (el) => el.offsetParent !== null || el === document.activeElement,
      );
    };

    if (container && !container.contains(document.activeElement)) {
      const focusables = getFocusables();
      const first = focusables[0];
      if (first) {
        first.focus({ preventScroll: true });
      } else {
        container.focus({ preventScroll: true });
      }
    }

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab" || !container) return;
      const focusables = getFocusables();
      if (focusables.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusables[0]!;
      const last = focusables[focusables.length - 1]!;
      if (event.shiftKey) {
        if (document.activeElement === first || !container.contains(document.activeElement)) {
          event.preventDefault();
          last.focus();
        }
      } else if (document.activeElement === last || !container.contains(document.activeElement)) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      if (opener && typeof opener.focus === "function" && opener.isConnected) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [open, dialogRef]);
}

export interface ModalDialogProps {
  open: boolean;
  ariaLabel: string;
  onClose: () => void;
  backdropClassName?: string;
  contentClassName: string;
  children: ReactNode;
}

/** 统一的可访问弹窗容器（背景点击关闭 + Escape + 焦点锁定 + 关闭归还焦点）。 */
export function ModalDialog({
  open,
  ariaLabel,
  onClose,
  backdropClassName = "modal-backdrop",
  contentClassName,
  children,
}: ModalDialogProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  useDialogFocusTrap(open, dialogRef, onClose);

  if (!open) return null;

  return (
    <div
      className={backdropClassName}
      role="dialog"
      aria-modal="true"
      aria-label={ariaLabel}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div ref={dialogRef} className={contentClassName} tabIndex={-1}>
        {children}
      </div>
    </div>
  );
}
