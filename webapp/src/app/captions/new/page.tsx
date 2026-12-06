import { PageHeader } from "@/components/PageHeader";
import { CaptionForm } from "@/components/CaptionForm";
import { BackLink } from "@/components/BackLink";

export default function NewCaptionPage() {
  return (
    <>
      <PageHeader
        eyebrow="PUBLISHING / CAPTIONS"
        title="Add caption"
        meta="A caption is a unique name + the text published with each video. The worker rotates them by least-used."
      />
      <div className="px-8 py-10 max-w-2xl">
        <CaptionForm />
        <div className="mt-8 text-sm">
          <BackLink href="/captions">← back to captions</BackLink>
        </div>
      </div>
    </>
  );
}
