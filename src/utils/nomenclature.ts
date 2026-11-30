// CN 2026 (Taric) nomenclature lookup, mirroring the AuthentiQ
// NomenclatureInput behaviour: accent-insensitive search over the KSH
// catalogue, values formatted as "label [CN code]".

export const normalizeSearch = (value: unknown) =>
  String(value ?? "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .trim();

export function searchNomenclature(rows: [string, string][], query: string, limit = 12) {
  const needle = normalizeSearch(query);
  const tokens = needle.split(/\s+/).filter(Boolean);
  if (needle.length < 2 || needle.length > 254) return [];
  const codeQuery = needle.replace(/\s/g, "");
  return rows
    .map(([code, label]) => {
      const text = normalizeSearch(label);
      const score =
        code === codeQuery
          ? 0
          : code.startsWith(codeQuery)
            ? 1
            : text === needle
              ? 2
              : text.startsWith(needle)
                ? 3
                : tokens.every((token) => text.includes(token))
                  ? 4
                  : Infinity;
      return { code, label, score };
    })
    .filter((row) => Number.isFinite(row.score))
    .sort((a, b) => a.score - b.score || a.label.length - b.label.length || a.code.localeCompare(b.code))
    .slice(0, limit);
}

export function nomenclatureValue(row: { code: string; label: string }, maxLength = 120) {
  const suffix = ` [CN ${row.code}]`;
  const label =
    row.label.length + suffix.length > maxLength
      ? row.label.slice(0, maxLength - suffix.length - 1).trimEnd() + "…"
      : row.label;
  return label + suffix;
}

const catalogues = new Map<string, Promise<[string, string][]>>();

export function loadNomenclature(lang: "hu" | "en"): Promise<[string, string][]> {
  if (!catalogues.has(lang)) {
    const pending = fetch(`/flow-editor/data/cn2026-${lang}.json`)
      .then((res) => {
        if (!res.ok) throw new Error(`catalogue unavailable (${res.status})`);
        return res.json();
      })
      .then((data) => data.rows as [string, string][]);
    catalogues.set(lang, pending);
    pending.catch(() => {
      catalogues.delete(lang);
    });
  }
  return catalogues.get(lang)!;
}

export function currentLang(): "hu" | "en" {
  try {
    const parent = window.parent?.document?.documentElement?.lang;
    if (parent) return parent.startsWith("hu") ? "hu" : "en";
  } catch {
    /* cross-origin parent */
  }
  try {
    const own = document.documentElement.lang;
    if (own) return own.startsWith("hu") ? "hu" : "en";
  } catch {
    /* ignore */
  }
  return "hu";
}
