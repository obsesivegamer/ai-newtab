export interface StoredHomepage {
  code: string;
  timestamp: string;
}

async function readHomepage(base: string, authorization: string): Promise<StoredHomepage | null> {
  const response = await fetch(`${base}/api/homepage`, {
    headers: { Authorization: authorization, Accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 404) return null;
  if (response.status === 401 || response.status === 403) {
    throw new Error(`readback rejected (${response.status})`);
  }
  if (!response.ok) throw new Error(`readback failed (${response.status})`);
  const body = (await response.json()) as { code?: unknown; timestamp?: unknown };
  if (typeof body.code !== "string" || typeof body.timestamp !== "string") {
    throw new Error("readback was not a homepage");
  }
  return { code: body.code, timestamp: body.timestamp };
}

/**
 * PUT the page, then GET it back. Succeeds only when the stored code matches
 * and the stored timestamp moved (or this was the first page).
 */
export async function publishHomepage(
  base: string,
  authorization: string,
  homepage: StoredHomepage,
): Promise<{ timestamp: string; previousTimestamp: string | null }> {
  const before = await readHomepage(base, authorization);
  const response = await fetch(`${base}/api/homepage`, {
    method: "PUT",
    headers: {
      Authorization: authorization,
      Accept: "application/json",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ code: homepage.code, timestamp: homepage.timestamp }),
    signal: AbortSignal.timeout(20_000),
  });
  if (response.status === 401 || response.status === 403) throw new Error(`publish rejected (${response.status})`);
  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`publish failed (${response.status})${detail ? `: ${detail.slice(0, 180)}` : ""}`);
  }
  const after = await readHomepage(base, authorization);
  if (!after) throw new Error("readback found no homepage");
  if (after.code !== homepage.code) throw new Error("readback code did not match the page that was sent");
  if (!after.timestamp) throw new Error("readback has no timestamp");
  if (before && after.timestamp === before.timestamp) throw new Error("timestamp did not change");
  return { timestamp: after.timestamp, previousTimestamp: before?.timestamp ?? null };
}
