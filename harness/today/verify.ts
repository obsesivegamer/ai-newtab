import { transform } from "sucrase";
import React from "react";
import { renderToString } from "react-dom/server";

const MAX_BYTES = 2_000_000;

export type HomepageCheck = { ok: true; bytes: number } | { ok: false; reason: string };

/**
 * The same compile path as `harness/verify-homepage.ts`: sucrase, then evaluate
 * with only React, then server-render. A page that fails this is not published.
 */
export function checkHomepageSource(source: string): HomepageCheck {
  if (typeof source !== "string" || source.trim() === "") return { ok: false, reason: "empty source" };
  const bytes = Buffer.byteLength(source);
  if (bytes > MAX_BYTES) return { ok: false, reason: `source is ${bytes} bytes, over ${MAX_BYTES}` };
  if (!/PersonalizedHomepage\b/.test(source)) return { ok: false, reason: "source does not define PersonalizedHomepage" };
  if (!/export\s+default\b/.test(source)) return { ok: false, reason: "source does not default-export the component" };

  let js: string;
  try {
    js = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "classic" }).code;
  } catch (err) {
    return { ok: false, reason: `transpile failed: ${err instanceof Error ? err.message : err}` };
  }

  const module_ = { exports: {} as { default?: unknown; PersonalizedHomepage?: unknown } };
  const require_ = (name: string) => {
    if (name === "react") return React;
    throw new Error(`imported "${name}"`);
  };
  try {
    new Function("require", "module", "exports", "React", js)(require_, module_, module_.exports, React);
  } catch (err) {
    return { ok: false, reason: `evaluate failed: ${err instanceof Error ? err.message : err}` };
  }
  const component = module_.exports.default ?? module_.exports.PersonalizedHomepage;
  if (typeof component !== "function") return { ok: false, reason: "default export is not a component" };
  try {
    const html = renderToString(React.createElement(component as React.ComponentType));
    if (html.trim().length < 8) return { ok: false, reason: "rendered output is empty" };
  } catch (err) {
    return { ok: false, reason: `render failed: ${err instanceof Error ? err.message : err}` };
  }
  return { ok: true, bytes };
}
