import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import { cx } from "./cx";
import { glassClasses } from "./GlassPanel";

export interface MenuSheetProps {
  id: string;
  open: boolean;
  onClose: () => void;
  /** The button that opens the sheet: focus returns here on Escape. */
  triggerRef: RefObject<HTMLElement | null>;
  /** Accessible name for the sheet. */
  label: string;
  className?: string;
  children: ReactNode;
}

/**
 * A floating glass sheet that drops from a trigger button (phone nav,
 * display options). On open it focuses its first link/button; Escape closes
 * and returns focus to the trigger; a pointer press outside closes it.
 * Pair the trigger with aria-expanded + aria-controls={id}.
 */
export function MenuSheet({ id, open, onClose, triggerRef, label, className, children }: MenuSheetProps) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    ref.current?.querySelector<HTMLElement>("a, button, [tabindex]:not([tabindex='-1'])")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
        triggerRef.current?.focus();
      }
    };
    const onPointer = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!ref.current?.contains(t) && !triggerRef.current?.contains(t)) onClose();
    };
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [open, onClose, triggerRef]);

  if (!open) return null;
  return (
    <div
      ref={ref}
      id={id}
      role="region"
      aria-label={label}
      className={cx(glassClasses("strong", "card", true), "p-2 shadow-menu", className)}
    >
      {children}
    </div>
  );
}

/** Row inside a MenuSheet: full-width, 48px tall touch target. */
export const menuItemClasses = (active = false) =>
  cx(
    "flex w-full items-center justify-between gap-3 rounded-xl px-4 py-3 text-base text-left transition-colors cursor-pointer",
    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white focus-visible:ring-offset-2 focus-visible:ring-offset-deep-space",
    active
      ? "bg-primary/25 text-white font-semibold border-l-4 border-white"
      : "text-soft-gray hover:text-white hover:bg-white/[0.06] border-l-4 border-transparent"
  );
