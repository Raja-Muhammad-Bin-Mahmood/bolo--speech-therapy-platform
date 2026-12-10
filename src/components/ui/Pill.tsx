import type { HTMLAttributes, ReactNode } from "react";
import { cx } from "./cx";

export type PillTone = "neutral" | "selected";

const tones: Record<PillTone, string> = {
  neutral: "bg-white/5 text-soft-gray/60",
  selected: "bg-primary/20 text-white",
};

export interface PillProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: PillTone;
  icon?: ReactNode;
}

/** A small label. Status pills carry an icon or text, never colour alone. */
export function Pill({ tone = "neutral", icon, className, children, ...rest }: PillProps) {
  return (
    <span
      className={cx(
        "inline-flex items-center gap-1 rounded-control px-2 py-0.5 text-caption whitespace-nowrap",
        tones[tone],
        className
      )}
      {...rest}
    >
      {icon}
      {children}
    </span>
  );
}
