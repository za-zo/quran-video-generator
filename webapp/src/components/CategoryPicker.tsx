"use client";

/**
 * CategoryPicker — searchable multi-select over the categories, for the
 * posting policy (Auto Post settings + the manual post popup).
 *
 * Used when "random category" is disabled: the operator picks one category
 * (always that one) or several (the worker then applies the least-posted
 * rotation among those only).
 *
 * Design constraints (same as the caption picker):
 *   - SEARCHABLE: options are fetched from /api/categories?search=…
 *     (top 8, least-posted first) instead of dumping every category into
 *     a <select>;
 *   - each option shows the posting stats: "[name] [N posted · N ready]"
 *     (posted = videos from that category already published — the number
 *     the rotation minimizes; ready = eligible unposted videos left);
 *   - a category can be selected ONCE only (already-selected options are
 *     shown greyed with a check, and clicking them does nothing);
 *   - selected categories render as rows with an [x] button to remove them.
 */

import { useEffect, useRef, useState } from "react";

export type SelectedCategory = {
  _id: string;
  name: string;
  posted_count: number;
  available_count: number;
};

const DROPDOWN_LIMIT = 8;

export function CategoryPicker({
  selected,
  onChange,
  disabled = false,
}: {
  selected: SelectedCategory[];
  onChange: (next: SelectedCategory[]) => void;
  disabled?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SelectedCategory[]>([]);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  const selectedIds = new Set(selected.map((c) => c._id));

  // Fetch matching categories (debounced) whenever the picker is open.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    const t = setTimeout(async () => {
      try {
        const params = new URLSearchParams({
          search: query,
          pageSize: String(DROPDOWN_LIMIT),
          sort: "posted",
          dir: "asc",
          page: "1",
        });
        const res = await fetch(`/api/categories?${params.toString()}`, {
          cache: "no-store",
        });
        const data = await res.json();
        if (!cancelled) {
          setResults(Array.isArray(data.categories) ? data.categories : []);
        }
      } catch {
        if (!cancelled) setResults([]);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, 220);
    return () => {
      cancelled = true;
      clearTimeout(t);
    };
  }, [open, query]);

  // Close the dropdown when clicking outside of it.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [open]);

  function addCategory(c: SelectedCategory) {
    if (selectedIds.has(String(c._id))) return; // selectable only once
    onChange([
      ...selected,
      {
        _id: String(c._id),
        name: String(c.name),
        posted_count: Number(c.posted_count ?? 0),
        available_count: Number(c.available_count ?? 0),
      },
    ]);
  }

  function removeCategory(id: string) {
    onChange(selected.filter((c) => c._id !== id));
  }

  return (
    <div ref={boxRef} className="relative">
      <div>
        <label className="block eyebrow mb-3">ADD A CATEGORY</label>
        <input
          type="text"
          className="field-input"
          placeholder={
            open ? "Search categories by name…" : "Click to search categories…"
          }
          value={query}
          disabled={disabled}
          onFocus={() => setOpen(true)}
          onChange={(e) => {
            setQuery(e.target.value);
            setOpen(true);
          }}
        />
      </div>

      {open && (
        <div className="absolute z-20 left-0 right-0 mt-1 bg-paper hairline-all shadow-lg max-h-72 overflow-y-auto scroll-archive">
          {loading && (
            <p className="text-2xs text-mute font-mono px-4 py-3">searching…</p>
          )}
          {!loading && results.length === 0 && (
            <p className="text-2xs text-mute font-mono px-4 py-3">
              {query
                ? "no category matches this search"
                : "no category yet — create some on /categories first"}
            </p>
          )}
          {!loading &&
            results.map((c) => {
              const already = selectedIds.has(String(c._id));
              return (
                <button
                  key={String(c._id)}
                  type="button"
                  disabled={already}
                  onClick={() => addCategory(c)}
                  className={`w-full flex items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors ${
                    already
                      ? "opacity-45 cursor-default"
                      : "hover:bg-paperRaised/60 cursor-pointer"
                  }`}
                  title={
                    already
                      ? "already selected"
                      : `${c.posted_count} video(s) from this category already posted · ${c.available_count} ready to post`
                  }
                >
                  <span className="text-sm text-ink truncate">{c.name}</span>
                  {/* "[name] [usage]" option format, posting-flavoured */}
                  <span className="num text-2xs text-mute hairline-all px-2 py-0.5 shrink-0">
                    {already ? "✓ selected" : `${c.posted_count} posted · ${c.available_count} ready`}
                  </span>
                </button>
              );
            })}
          <div className="hairline-t px-4 py-2 flex items-center justify-between">
            <span className="text-2xs text-mute">{selected.length} selected</span>
            <button
              type="button"
              className="text-2xs text-mute hover:text-ink font-mono uppercase tracking-wide-2"
              onClick={() => setOpen(false)}
            >
              close
            </button>
          </div>
        </div>
      )}

      {/* selected categories — one row each, with an [x] to remove */}
      {selected.length > 0 && (
        <ul className="mt-3 space-y-1.5">
          {selected.map((c) => (
            <li
              key={c._id}
              className="flex items-center justify-between gap-3 hairline-all px-3 py-1.5 bg-paperSoft/60"
            >
              <span className="flex items-baseline gap-3 min-w-0">
                <span className="text-sm text-ink truncate">{c.name}</span>
                <span className="num text-2xs text-mute shrink-0">
                  {c.posted_count} posted · {c.available_count} ready
                </span>
              </span>
              <button
                type="button"
                onClick={() => removeCategory(c._id)}
                className="w-6 h-6 hairline-all text-mute hover:text-failed hover:border-failed transition-colors text-xs font-mono shrink-0"
                aria-label={`Remove ${c.name}`}
                title={`Remove ${c.name}`}
              >
                ✕
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
