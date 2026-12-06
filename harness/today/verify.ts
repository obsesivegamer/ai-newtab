import { transform } from "sucrase";

const MAX_BYTES = 2_000_000;

export type HomepageCheck = { ok: true; bytes: number } | { ok: false; reason: string };

/**
 * The model output is untrusted. These never get as far as a transpile.
 * The check does not run the component: Node's vm is not a boundary, and the
 * host React object would let the page reach this process.
 */
const FORBIDDEN: Array<[RegExp, string]> = [
  [/\bprocess\b/, "process"],
  [/\bfetch\s*\(/, "fetch"],
  [/\brequire\s*\(/, "require"],
  [/\bimport\s*\(/, "dynamic import"],
  [/\beval\s*\(/, "eval"],
  [/\bFunction\s*\(/, "Function"],
  [/\bglobalThis\b/, "globalThis"],
  [/\bchild_process\b/, "child_process"],
  [/\bDeno\b/, "Deno"],
  [/\bBun\b/, "Bun"],
];

function forbidden(source: string): string | null {
  for (const [pattern, name] of FORBIDDEN) {
    if (pattern.test(source)) return `source uses ${name}`;
  }
  return null;
}

/**
 * Sucrase rewrites import and export-from into require(). The only allowed
 * module is "react". keepUnusedImports retains an unused import; import type
 * is erased.
 */
export function nonReactImportReason(source: string): string | null {
  let js: string;
  try {
    js = transform(source, {
      transforms: ["typescript", "jsx", "imports"],
      jsxRuntime: "classic",
      keepUnusedImports: true,
    }).code;
  } catch (err) {
    return `transpile failed: ${err instanceof Error ? err.message : err}`;
  }
  const modules = [...js.matchAll(/\brequire\(\s*['"]([^'"]+)['"]\s*\)/g)].map((match) => match[1]);
  if (modules.some((name) => name !== "react")) return "source uses a non-React import";
  return null;
}

/**
 * Prove the page parses as the component contract. Sucrase is the compile
 * check. The function is not called here.
 */
export function checkHomepageSource(source: string): HomepageCheck {
  if (typeof source !== "string" || source.trim() === "") return { ok: false, reason: "empty source" };
  const bytes = Buffer.byteLength(source);
  if (bytes > MAX_BYTES) return { ok: false, reason: `source is ${bytes} bytes, over ${MAX_BYTES}` };
  if (!/PersonalizedHomepage\b/.test(source)) return { ok: false, reason: "source does not define PersonalizedHomepage" };
  if (!/export\s+default\b/.test(source)) return { ok: false, reason: "source does not default-export the component" };
  const blocked = forbidden(source);
  if (blocked) return { ok: false, reason: blocked };
  const imports = nonReactImportReason(source);
  if (imports) return { ok: false, reason: imports };
  return { ok: true, bytes };
}
