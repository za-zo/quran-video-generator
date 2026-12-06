"use client";

/**
 * CaptionForm — create / edit / delete one caption of the library.
 *
 * A caption has two pieces of information: a unique name (to find it in
 * pickers) and the text used as the post text on social platforms
 * ({{audio_name}} / {{video_url}} placeholders are resolved at post time).
 * usage_count / last_used_at are maintained by the worker and shown
 * read-only.
 */

import { useRouter } from "next/navigation";
import { useState } from "react";
import { ConfirmDialog } from "./ConfirmDialog";
import { FormField, useFormValidation, validators } from "./FormField";
import { FormStatus } from "./FormStatus";
import { useNavigateWithRefresh } from "@/lib/navigate";
import { formatRelative } from "@/lib/format";

type CaptionValues = {
  name: string;
  text: string;
};

export function CaptionForm({
  caption,
}: {
  caption?: {
    _id: string;
    name: string;
    text: string;
    usage_count: number;
    last_used_at: Date | string | null;
  };
}) {
  const router = useRouter();
  const navigate = useNavigateWithRefresh();
  const isNew = !caption;
  const [name, setName] = useState(caption?.name ?? "");
  const [text, setText] = useState(caption?.text ?? "");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const { errors, validate, clearField, setFieldError } = useFormValidation<CaptionValues>({
    name: validators.required("Name"),
    text: validators.required("Text"),
  });

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    setSuccess(null);

    const ok = validate({ name, text });
    if (!ok) return;

    setSubmitting(true);

    const payload = {
      name: name.trim(),
      text: text.trim(),
    };

    try {
      const url = isNew ? "/api/captions" : `/api/captions/${caption!._id}`;
      const res = await fetch(url, {
        method: isNew ? "POST" : "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        const msg = body.error || `request failed (${res.status})`;
        if (res.status === 409 && /already exists/i.test(msg)) {
          setFieldError("name", msg);
        } else {
          setFormError(msg);
        }
        setSubmitting(false);
        return;
      }
      if (isNew) {
        navigate("/captions");
      } else {
        setSuccess(`Caption "${name}" updated.`);
        router.refresh();
      }
    } catch (err) {
      setFormError(String(err));
    } finally {
      setSubmitting(false);
    }
  }

  async function onDelete() {
    setSubmitting(true);
    setFormError(null);
    try {
      const res = await fetch(`/api/captions/${caption!._id}`, { method: "DELETE" });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        setFormError(body.error || `delete failed (${res.status})`);
        setSubmitting(false);
        return;
      }
      navigate("/captions");
    } catch (err) {
      setFormError(String(err));
      setSubmitting(false);
    }
  }

  return (
    <>
      <form onSubmit={onSubmit} noValidate className="space-y-6 max-w-2xl">
        <FormField
          label="Name"
          required
          error={errors.name}
          hint="unique — used to find this caption in the auto-post picker"
        >
          <input
            type="text"
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              clearField("name");
              if (success) setSuccess(null);
            }}
            className={`field-input ${errors.name ? "field-input-error" : ""}`}
            placeholder="e.g. Morning reminder"
            maxLength={120}
          />
        </FormField>

        <FormField
          label="Text"
          required
          error={errors.text}
          hint="published as the post text · placeholders: {{audio_name}} {{video_url}}"
        >
          <textarea
            className={`field-input min-h-[120px] resize-y ${errors.text ? "field-input-error" : ""}`}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              clearField("text");
              if (success) setSuccess(null);
            }}
            placeholder={
              "Take a moment to listen — {{audio_name}}\nShare it with someone who needs it today.\n\n#quran #quranrecitation"
            }
            maxLength={2200}
          />
          <p className="text-2xs text-mute mt-1 num">{text.length} / 2200</p>
        </FormField>

        {!isNew && (
          <div className="text-2xs text-mute font-mono">
            used {caption!.usage_count} time{caption!.usage_count === 1 ? "" : "s"}
            {" · "}last used {formatRelative(caption!.last_used_at)}
          </div>
        )}

        <FormStatus
          success={success}
          error={formError}
          onDismiss={() => {
            if (success) setSuccess(null);
            if (formError) setFormError(null);
          }}
        />

        <div className="flex items-center gap-4 pt-2">
          <button type="submit" disabled={submitting} className="btn-primary">
            {submitting ? "Saving…" : isNew ? "Add caption" : "Save changes"}
          </button>
        </div>
        {!isNew && (
          <div className="pt-6 hairline-t">
            <button
              type="button"
              onClick={() => setConfirmDelete(true)}
              className="btn-danger"
            >
              Delete caption
            </button>
          </div>
        )}
      </form>
      {confirmDelete && (
        <ConfirmDialog
          title="Delete caption?"
          message={`This will permanently remove "${caption!.name}" from the library. Posts already published with it are not affected.`}
          confirmLabel="Delete"
          onConfirm={onDelete}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
    </>
  );
}
