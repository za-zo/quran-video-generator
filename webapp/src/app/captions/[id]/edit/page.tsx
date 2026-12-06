import { ObjectId } from "mongodb";
import { notFound } from "next/navigation";
import { getDb } from "@/lib/mongo";
import { stringifyIds } from "@/lib/types";
import { PageHeader } from "@/components/PageHeader";
import { CaptionForm } from "@/components/CaptionForm";
import { BackLink } from "@/components/BackLink";
import { truncateName } from "@/lib/format";

export const dynamic = "force-dynamic";

async function getCaption(id: string) {
  let oid: ObjectId;
  try {
    oid = new ObjectId(id);
  } catch {
    return null;
  }
  const db = await getDb();
  const doc = await db.collection("captions").findOne({ _id: oid });
  if (!doc) return null;
  const s = stringifyIds(doc) as any;
  return {
    _id: String(s._id),
    name: String(s.name ?? ""),
    text: String(s.text ?? ""),
    usage_count: Number(s.usage_count ?? 0),
    last_used_at: s.last_used_at ?? null,
  };
}

export default async function EditCaptionPage({
  params,
}: {
  params: { id: string };
}) {
  const caption = await getCaption(params.id);
  if (!caption) notFound();

  return (
    <>
      <PageHeader
        eyebrow="PUBLISHING / CAPTIONS"
        title={`Edit: ${truncateName(caption.name, 50)}`}
        meta="Update the name or the text. usage_count is maintained by the worker."
      />
      <div className="px-8 py-10 max-w-2xl">
        <CaptionForm caption={caption} />
        <div className="mt-8 text-sm">
          <BackLink href="/captions">← back to captions</BackLink>
        </div>
      </div>
    </>
  );
}
