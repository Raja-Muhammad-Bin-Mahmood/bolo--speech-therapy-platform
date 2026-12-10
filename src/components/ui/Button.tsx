import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { Link, type LinkProps } from "react-router-dom";
import { cx, focusRing } from "./cx";

export type ButtonVariant = "primary" | "glass" | "ghost";
export type ButtonSize = "sm" | "md" | "lg" | "icon";

const base =
  "inline-flex items-center justify-center gap-1.5 rounded-control font-medium whitespace-nowrap select-none cursor-pointer " +
  "transition-[background-color,color,transform,box-shadow] duration-[var(--motion-fast)] ease-liquid " +
  "active:scale-[0.97] disabled:opacity-50 disabled:pointer-events-none";

const variants: Record<ButtonVariant, string> = {
  // The one filled action per view.
  primary: "bg-primary hover:bg-primary-hover text-white shadow-glow-sm",
  // Secondary control on glass: a lighter pane of the same material.
  glass: "text-white bg-white/[0.06] border border-white/[0.12] hover:bg-white/[0.12]",
  // Tertiary: text only.
  ghost: "text-soft-gray hover:text-white",
};

// Sizes are complete: don't pass padding/text-size overrides in className
// (two utilities for the same property have no guaranteed order).
const sizes: Record<ButtonSize, string> = {
  sm: "text-sm px-3 py-2",
  md: "text-sm px-4 py-1.5",
  lg: "font-heading font-semibold px-8 py-3.5",
  // Square hit area of at least 36px for icon-only buttons.
  icon: "w-9 h-9",
};

export function buttonClasses(variant: ButtonVariant = "primary", size: ButtonSize = "md", className?: string) {
  return cx(base, variants[variant], sizes[size], focusRing, className);
}

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  children?: ReactNode;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = "primary", size = "md", className, type = "button", ...rest },
  ref
) {
  return <button ref={ref} type={type} className={buttonClasses(variant, size, className)} {...rest} />;
});

export interface ButtonLinkProps extends LinkProps {
  variant?: ButtonVariant;
  size?: ButtonSize;
}

/** A router link that looks like a Button (navigation stays a link). */
export function ButtonLink({ variant = "primary", size = "md", className, ...rest }: ButtonLinkProps) {
  return <Link className={buttonClasses(variant, size, className)} {...rest} />;
}
