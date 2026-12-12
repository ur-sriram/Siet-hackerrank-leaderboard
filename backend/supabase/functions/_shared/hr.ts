/* HackerRank public profile probe used to validate that a submitted
 * username really exists. Best effort only: if HackerRank cannot be reached
 * the caller keeps the participant in "pending" state instead of guessing. */

const HR = "https://www.hackerrank.com";
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

export interface UsernameProbe {
  exists: boolean;
  checked: boolean;
  displayName: string | null;
  hackerId: string | null;
}

export async function hackerExists(username: string, timeoutMs = 8000): Promise<UsernameProbe> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(HR + "/rest/hackers/" + encodeURIComponent(username), {
      headers: { "User-Agent": UA, Accept: "application/json" },
      signal: ctrl.signal,
    });
    if (res.status === 404) {
      return { exists: false, checked: true, displayName: null, hackerId: null };
    }
    if (!res.ok) {
      // 403/429/5xx -> HackerRank could not answer; treat as "not checked".
      throw new Error("HackerRank responded with " + res.status);
    }
    const body: any = await res.json();
    const model = body && body.model ? body.model : body;
    if (!model || !model.username) {
      return { exists: false, checked: true, displayName: null, hackerId: null };
    }
    return {
      exists: true,
      checked: true,
      displayName: model.display_name || model.name || model.username,
      hackerId: model.id ? String(model.id) : null,
    };
  } finally {
    clearTimeout(timer);
  }
}
