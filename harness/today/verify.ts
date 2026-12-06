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
  [/^\s*(?:import|export)\b[^\n]*\bfrom\s+['"](?!react['"])/m, "a non-React import"],
  [/^\s*import\s*['"](?!react['"])/m, "a non-React import"],
];

function forbidden(source: string): string | null {
  for (const [pattern, name] of FORBIDDEN) {
    if (pattern.test(source)) return `source uses ${name}`;
  }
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

  try {
    transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "classic" });
  } catch (err) {
    return { ok: false, reason: `transpile failed: ${err instanceof Error ? err.message : err}` };
  }
  return { ok: true, bytes };
}
