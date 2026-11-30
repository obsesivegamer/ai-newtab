import { loadArchivePassword } from "./storage";

/** Matches Amber's AMBER_READER_USERNAME default. The HTML login ignores the name; Basic does not. */
export const AMBER_BASIC_USER = "amber";

export function basicAuthorization(user: string, password: string): string {
  const bytes = new TextEncoder().encode(`${user}:${password}`);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `Basic ${btoa(binary)}`;
}

/**
 * Cookie session when the browser has one, plus Basic when an archive password
 * is saved. No password and no cookie is the same request as before.
 */
export async function amberFetchInit(extra?: HeadersInit): Promise<RequestInit> {
  const headers = new Headers(extra);
  try {
    const password = await loadArchivePassword();
    if (password && !headers.has("Authorization")) {
      headers.set("Authorization", basicAuthorization(AMBER_BASIC_USER, password));
    }
  } catch {
    /* hosts without extension storage (unit tests) send no Basic header */
  }
  return { credentials: "include", headers };
}
