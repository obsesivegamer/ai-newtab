import { loadArchivePassword, loadArchiveUsername } from "./storage";

/** Matches Amber's AMBER_READER_USERNAME default. Basic auth checks this name. */
export const AMBER_BASIC_USER = "amber";

export function basicAuthorization(user: string, password: string): string {
  const bytes = new TextEncoder().encode(`${user}:${password}`);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return `Basic ${btoa(binary)}`;
}

/** Last Basic header read from storage. `undefined` until the first read. A keepalive push uses this and does not wait. */
let cachedAuthorization: string | null | undefined;

export function rememberArchiveCredentials(username: string, password: string): void {
  const user = username.trim() || AMBER_BASIC_USER;
  cachedAuthorization = password ? basicAuthorization(user, password) : null;
}

export function rememberArchivePassword(password: string): void {
  rememberArchiveCredentials(AMBER_BASIC_USER, password);
}

function withAuth(extra?: HeadersInit): RequestInit {
  const headers = new Headers(extra);
  if (cachedAuthorization && !headers.has("Authorization")) headers.set("Authorization", cachedAuthorization);
  return { credentials: "include", headers };
}

/**
 * Cookie session when the browser has one, plus Basic when an archive password
 * is saved. No password means no Authorization header.
 */
export async function amberFetchInit(extra?: HeadersInit): Promise<RequestInit> {
  try {
    const [username, password] = await Promise.all([loadArchiveUsername(), loadArchivePassword()]);
    rememberArchiveCredentials(username, password);
  } catch {
    if (cachedAuthorization === undefined) cachedAuthorization = null;
  }
  return withAuth(extra);
}

/** No storage read. A `pagehide` keepalive request has to start in the same turn. */
export function amberFetchInitNow(extra?: HeadersInit): RequestInit {
  return withAuth(extra);
}
