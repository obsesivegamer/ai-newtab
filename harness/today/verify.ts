import vm from "node:vm";
import { transform } from "sucrase";
import React from "react";
import { renderToString } from "react-dom/server";

const MAX_BYTES = 2_000_000;

export type HomepageCheck = { ok: true; bytes: number } | { ok: false; reason: string };

/** The model output is untrusted. These never get as far as being run. */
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
  [/from\s+['"](?!react['"])/, "a non-React import"],
];

function forbidden(source: string): string | null {
  for (const [pattern, name] of FORBIDDEN) {
    if (pattern.test(source)) return `source uses ${name}`;
  }
  return null;
}

/**
 * Transpile, then run the component in a fresh vm context with no `process`,
 * no filesystem, and string-eval turned off. The parent credentials are not
 * in that context. A page that fails this is not published.
 */
export function checkHomepageSource(source: string): HomepageCheck {
  if (typeof source !== "string" || source.trim() === "") return { ok: false, reason: "empty source" };
  const bytes = Buffer.byteLength(source);
  if (bytes > MAX_BYTES) return { ok: false, reason: `source is ${bytes} bytes, over ${MAX_BYTES}` };
  if (!/PersonalizedHomepage\b/.test(source)) return { ok: false, reason: "source does not define PersonalizedHomepage" };
  if (!/export\s+default\b/.test(source)) return { ok: false, reason: "source does not default-export the component" };
  const blocked = forbidden(source);
  if (blocked) return { ok: false, reason: blocked };

  let js: string;
  try {
    js = transform(source, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "classic" }).code;
  } catch (err) {
    return { ok: false, reason: `transpile failed: ${err instanceof Error ? err.message : err}` };
  }

  const module_ = { exports: {} as { default?: unknown; PersonalizedHomepage?: unknown } };
  const sandbox = {
    require(name: string) {
      if (name === "react") return React;
      throw new Error(`imported "${name}"`);
    },
    module: module_,
    exports: module_.exports,
    React,
    console: { log() {}, warn() {}, error() {}, info() {}, debug() {} },
    Date,
    Math,
    JSON,
    Object,
    Array,
    String,
    Number,
    Boolean,
    RegExp,
    Map,
    Set,
    WeakMap,
    WeakSet,
    Symbol,
    Promise,
    Intl,
    Error,
    TypeError,
    RangeError,
    ReferenceError,
    SyntaxError,
    parseInt,
    parseFloat,
    isNaN,
    isFinite,
    NaN,
    Infinity,
    undefined,
    encodeURI,
    decodeURI,
    encodeURIComponent,
    decodeURIComponent,
  };
  try {
    const context = vm.createContext(sandbox, { codeGeneration: { strings: false, wasm: false } });
    vm.runInContext(js, context, { timeout: 1000 });
  } catch (err) {
    return { ok: false, reason: `evaluate failed: ${err instanceof Error ? err.message : err}` };
  }
  const component = module_.exports.default ?? module_.exports.PersonalizedHomepage;
  if (typeof component !== "function") return { ok: false, reason: "default export is not a component" };
  try {
    const html = renderToString(React.createElement(component as React.ComponentType));
    if (html.trim().length < 8) return { ok: false, reason: "rendered output is empty" };
    if (process.env.ANTHROPIC_API_KEY && html.includes(process.env.ANTHROPIC_API_KEY)) {
      return { ok: false, reason: "rendered output contained a parent credential" };
    }
  } catch (err) {
    return { ok: false, reason: `render failed: ${err instanceof Error ? err.message : err}` };
  }
  return { ok: true, bytes };
}
