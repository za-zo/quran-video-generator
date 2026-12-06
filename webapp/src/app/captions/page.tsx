export const dynamic = "force-dynamic";

import Link from "next/link";
import { getDb } from "@/lib/mongo";
import { stringifyIds } from "@/lib/types";
import { PageHeader } from "@/components/PageHeader";
import { Pagination } from "@/components/Pagination";
import { SortBar, type SortOption } from "@/components/SortBar";
import { formatRelative } from "@/lib/format";

/**
 * /captions — the caption library used by auto-post.
 *
 * Each caption is a (unique name, text) pair. The worker picks the
 * caption with the fewest usages for each post (random mode) or the
 * least-used of the ones selected in the Auto Post settings, so the usage
 * count shown next to each caption tells you how the library is rotating.
 *
 * Search, sort and paginate without leaving the page (server component +
 * URL search params — same pattern as /videos and /audios).
 */

const DEFAULT_PAGE_SIZE = 10;
const PAGE_SIZE_OPTIONS = [10, 20, 50, 100];

function resolvePageSize(raw: string | undefined): number {
  const n = parseInt(raw ?? "", 10);
  if (PAGE_SIZE_OPTIONS.includes(n)) return n;
  return DEFAULT_PAGE_SIZE;
}

const SORT_OPTIONS: SortOption[] = [
  { label: "Name", value: "name" },
  { label: "Usage", value: "usage" },
  { label: "Last used", value: "last_used" },
  { label: "Created", value: "created" },
  { label: "Text", value: "text" },
];

const SORT_FIELDS: Record<string, { field: string; defaultDir: "asc" | "desc" }> = {
  name: { field: "name", defaultDir: "asc" },
  usage: { field: "usage_count", defaultDir: "asc" },
  last_used: { field: "last_used_at", defaultDir: "desc" },
  created: { field: "created_at", defaultDir: "desc" },
  text: { field: "text", defaultDir: "asc" },
};

export default async function CaptionsPage({
  searchParams,
}: {
  searchParams: {
    page?: string;
    sort?: string;
    dir?: string;
    search?: string;
    pageSize?: string;
  };
}) {
  const page = Math.max(1, parseInt(searchParams.page ?? "1", 10) || 1);
  const search = (searchParams.search ?? "").trim();
  const sortKey = searchParams.sort ?? "created";
  const sort = SORT_FIELDS[sortKey] ?? SORT_FIELDS.created;
  let dir: "asc" | "desc" =
    searchParams.dir === "asc" ? "asc" : searchParams.dir === "desc" ? "desc" : sort.defaultDir;
  const pageSize = resolvePageSize(searchParams.pageSize);

  const filter: Record<string, unknown> = {};
  if (search) {
    const safe = search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    filter.$or = [
      { name: { $regex: safe, $options: "i" } },
      { text: { $regex: safe, $options: "i" } },
    ];
  }

  const db = await getDb();
  const [total, docs] = await Promise.all([
    db.collection("captions").countDocuments(filter),
    db
      .collection("captions")
      .find(filter)
      .sort({ [sort.field]: dir === "asc" ? 1 : -1, _id: 1 })
      .skip((page - 1) * pageSize)
      .limit(pageSize)
      .toArray(),
  ]);
  const captions = docs.map((d: any) => stringifyIds(d) as any);
  const totalPages = Math.ceil(total / pageSize);

  return (
    <>
      <PageHeader
        eyebrow="PUBLISHING"
        title="Captions"
        meta="The caption library for auto-post. Each post carries the least-used caption (or one of the captions selected in the Auto Post settings) — no caption, no post."
        actions={
          <Link href="/captions/new" className="btn-primary">
            + Add caption
          </Link>
        }
      />

      <div className="px-8 py-10">
        {/* Search + sort */}
        <div className="flex items-end justify-between gap-8 mb-8 flex-wrap">
          <form className="max-w-md flex-1 min-w-[16rem]">
            <input
              type="text"
              name="search"
              defaultValue={search}
              placeholder="Search captions by name or text…"
              className="field-input"
            />
          </form>
          <SortBar
            options={SORT_OPTIONS}
            activeSort={sortKey}
            activeDir={dir}
            preserveParams={{ search: searchParams.search }}
          />
        </div>

        {captions.length === 0 ? (
          <div className="hairline-t pt-12 text-center">
            <div className="eyebrow mb-3">EMPTY LIBRARY</div>
            <h2 className="font-serif text-3xl mb-3">
              {search ? "No captions match your search" : "No captions yet"}
            </h2>
            <p className="text-mute text-sm max-w-md mx-auto">
              {search ? (
                "Try a different search term."
              ) : (
                <>
                  Auto-post will <span className="text-ink">stop and publish nothing</span>{" "}
                  while the library is empty — add at least one caption.
                </>
              )}
            </p>
          </div>
        ) : (
          <>
            <ul>
              {captions.map((c: any) => (
                <li key={c._id} className="hairline-b-soft last:border-b-0">
                  <div className="grid grid-cols-12 gap-4 px-2 py-4 items-start hover:bg-paperRaised/50 transition-colors">
                    {/* name + usage chip — "[name] [usage]" like the picker */}
                    <div className="col-span-12 md:col-span-4 flex items-center gap-3 flex-wrap min-w-0">
                      <Link
                        href={`/captions/${c._id}/edit`}
                        className="text-sm font-medium text-ink hover:text-accent transition-colors truncate"
                        title={c.name}
                      >
                        {c.name}
                      </Link>
                      <span
                        className="num text-2xs text-mute hairline-all px-2 py-0.5 shrink-0"
                        title="how many times this caption was published"
                      >
                        {c.usage_count ?? 0}
                      </span>
                    </div>
                    {/* text preview */}
                    <div className="col-span-12 md:col-span-6 min-w-0">
                      <p className="text-sm text-inkSoft whitespace-pre-line line-clamp-3 leading-relaxed">
                        {c.text}
                      </p>
                    </div>
                    {/* last used + edit */}
                    <div className="col-span-12 md:col-span-2 flex md:justify-end gap-4 items-center">
                      <span className="num text-2xs text-mute" title="last used">
                        {formatRelative(c.last_used_at)}
                      </span>
                      <Link href={`/captions/${c._id}/edit`} className="quiet-link text-2xs">
                        Edit →
                      </Link>
                    </div>
                  </div>
                </li>
              ))}
            </ul>

            <Pagination
              basePath="/captions"
              currentPage={page}
              totalPages={totalPages}
              searchParams={searchParams}
              pageSize={pageSize}
              totalItems={total}
            />
          </>
        )}
      </div>
    </>
  );
}
