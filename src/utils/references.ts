// Shared reference data for autocompletion: products, processes and tools
// already recorded in AuthentiQ. The editor is served same-origin from the
// AuthentiQ host, so /api endpoints are reachable directly.

export type References = {
  products: string[];
  processes: string[];
  tools: string[];
};

let cache: Promise<References> | null = null;

const SESSION_KEY = "authentiq.event-session";

const parseSession = (raw: string | null) => {
  try {
    const session = JSON.parse(raw || "null");
    return session?.token && session?.expiresAt > Date.now() ? session : null;
  } catch {
    return null;
  }
};

export function readSessionToken(): string | null {
  try {
    let local: string | null = null;
    try {
      local = window.localStorage.getItem(SESSION_KEY);
    } catch {
      /* storage unavailable */
    }
    const prefix = `${encodeURIComponent(SESSION_KEY)}=`;
    const match = document.cookie.split("; ").find((part) => part.startsWith(prefix));
    const shared = match ? decodeURIComponent(match.slice(prefix.length)) : null;
    const session = [parseSession(local), parseSession(shared)]
      .filter(Boolean)
      .sort((a, b) => b.expiresAt - a.expiresAt)[0];
    return session?.token ?? null;
  } catch {
    return null;
  }
}

export function loadReferences(): Promise<References> {
  if (!cache) {
    cache = (async () => {
      const out: References = { products: [], processes: [], tools: [] };
      try {
        const res = await fetch("/api/records?scope=all");
        if (res.ok) {
          const body = await res.json();
          for (const row of body.records || []) {
            const inst = row.doc?.instance || {};
            const title = String(inst.title || inst.type || "").trim();
            if (!title) continue;
            if (row.entry_kind === "harvest") out.products.push(title);
            else out.processes.push(title);
          }
        }
      } catch {
        /* references are optional */
      }
      out.products = [...new Set(out.products)];
      out.processes = [...new Set(out.processes)];
      try {
        const token = readSessionToken();
        if (token) {
          const res = await fetch("/api/tools", {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (res.ok) {
            const body = await res.json();
            out.tools = (body.tools || [])
              .filter((tool: any) => tool.active !== false)
              .map((tool: any) =>
                `${tool.name ?? ""} ${tool.quantity ?? ""} ${tool.unit ?? ""}`.replace(/\s+/g, " ").trim()
              )
              .filter(Boolean);
          }
        }
      } catch {
        /* tools need a signed-in session; skip silently */
      }
      out.tools = [...new Set(out.tools)];
      return out;
    })();
    cache.catch(() => {
      cache = null;
    });
  }
  return cache;
}
