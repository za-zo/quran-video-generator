"use client";

/**
 * CaptionPicker — searchable multi-select over the caption library.
 *
 * Used by the Auto Post settings when "random caption" is disabled: the
 * operator picks one caption (always used) or several (the worker then
 * applies the least-used rule among those only).
 *
 * Design constraints from the requirements:
 *   - SEARCHABLE: the library can be very large, so options are fetched
 *     from /api/captions?search=… (top 8, sorted by least-used) instead of
 *     dumping every caption into a <select>;
 *   - each option is rendered as "[name] [usage]";
 *   - a caption can be selected ONCE only (already-selected options are
 *     shown greyed with a check, and clicking them does nothing);
 *   - selected captions render as rows with an [x] button to remove them.
 */

import { useEffect, useRef, useState } from "react";
import type { CaptionDoc } from "@/lib/types";

export type SelectedCaption = { _id: string; name: string; usage_count: number };

const DROPDOWN_LIMIT = 8;

export function CaptionPicker({
  selected,
  onChange,
  disabled = false,
}: {
  selected: SelectedCaption[];
  onChange: (next: SelectedCaption[]) => void;
  disabled?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<CaptionDoc[]>([]);
  const [loading, setLoading] = useState(false);
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  const selectedIds = new Set(selected.map((c) => c._id));

  // Fetch matching captions (debounced) whenever the picker is open.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    const t = setTimeout(async () => {
      try {
        const params = new URLSearchParams({
          search: query,
          pageSize: String(DROPDOWN_LIMIT),
          sort: "usage",
          dir: "asc",
        });
        const res = await fetch(`/api/captions?${params.toString()}`, {
          cache: "no-store",
        });
        const data = await res.json();
        if (!cancelled) setResults(Array.isArray(data.captions) ? data.captions : []);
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

  function addCaption(c: CaptionDoc) {
    if (selectedIds.has(String(c._id))) return; // selectable only once
    onChange([...selected, {
      _id: String(c._id),
      name: String(c.name),
      usage_count: Number(c.usage_count ?? 0),
    }]);
  }

  function removeCaption(id: string) {
    onChange(selected.filter((c) => c._id !== id));
  }

  return (
    <div ref={boxRef} className="relative">
      <div>
        <label className="block eyebrow mb-3">ADD A CAPTION</label>
        <input
          type="text"
          className="field-input"
          placeholder={
            open ? "Search captions by name or text…" : "Click to search captions…"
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
                ? "no caption matches this search"
                : "no caption in the library — create some on /captions first"}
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
                  onClick={() => addCaption(c)}
                  className={`w-full flex items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors ${
                    already
                      ? "opacity-45 cursor-default"
                      : "hover:bg-paperRaised/60 cursor-pointer"
                  }`}
                  title={already ? "already selected" : String(c.text).slice(0, 120)}
                >
                  {/* "[name] [usage count]" option format */}
                  <span className="text-sm text-ink truncate">{c.name}</span>
                  <span className="num text-2xs text-mute hairline-all px-2 py-0.5 shrink-0">
                    {already ? "✓ selected" : c.usage_count ?? 0}
                  </span>
                </button>
              );
            })}
          <div className="hairline-t px-4 py-2 flex items-center justify-between">
            <span className="text-2xs text-mute">
              {selected.length} selected
            </span>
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

      {/* selected captions — one row each, with an [x] to remove */}
      {selected.length > 0 && (
        <ul className="mt-3 space-y-1.5">
          {selected.map((c) => (
            <li
              key={c._id}
              className="flex items-center justify-between gap-3 hairline-all px-3 py-1.5 bg-paperSoft/60"
            >
              <span className="flex items-baseline gap-3 min-w-0">
                <span className="text-sm text-ink truncate">{c.name}</span>
                <span className="num text-2xs text-mute shrink-0">{c.usage_count}</span>
              </span>
              <button
                type="button"
                onClick={() => removeCaption(c._id)}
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
