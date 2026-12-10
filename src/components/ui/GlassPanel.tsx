import { forwardRef, type HTMLAttributes } from "react";
import { cx } from "./cx";

export type GlassMaterial = "subtle" | "regular" | "strong";
export type GlassShape = "card" | "panel" | "pill";

const materials: Record<GlassMaterial, string> = {
  subtle: "glass-subtle",
  regular: "glass",
  strong: "glass-strong",
};
const shapes: Record<GlassShape, string> = {
  card: "rounded-card",
  panel: "rounded-panel",
  pill: "rounded-control",
};

export interface GlassPanelProps extends HTMLAttributes<HTMLDivElement> {
  material?: GlassMaterial;
  shape?: GlassShape;
  /** Floating chrome (nav, menus) gets a specular top edge and a shadow. */
  floating?: boolean;
}

/**
 * A pane of Bolo glass. Materials map to the .glass* classes in index.css,
 * which fall back to solid surfaces for low transparency, high contrast and
 * browsers without backdrop-filter. Use for chrome and controls; reading
 * content (transcripts, scripts, advice) sits on the quiet surfaces inside.
 */
export const GlassPanel = forwardRef<HTMLDivElement, GlassPanelProps>(function GlassPanel(
  { material = "regular", shape = "card", floating = false, className, ...rest },
  ref
) {
  return (
    <div
      ref={ref}
      className={cx(materials[material], shapes[shape], floating && "glass-edge", className)}
      {...rest}
    />
  );
});

/** Class string for elements that can't be a div (e.g. a motion.button card). */
export function glassClasses(material: GlassMaterial = "regular", shape: GlassShape = "card", floating = false) {
  return cx(materials[material], shapes[shape], floating && "glass-edge");
}
