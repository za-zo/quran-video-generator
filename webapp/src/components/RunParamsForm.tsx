"use client";

/**
 * RunParamsForm — the run parameters exposed by the old GitHub Actions
 * workflow (audio_count, clips_per_audio, clip_duration, recency decay,
 * category cooldown, log level, smoke test), as form fields.
 *
 * Values are kept as STRINGS ("" = empty/inherit) so the parent decides
 * the semantics on submit:
 *   - auto-run config page: empty  → null  → pipeline config.yaml default
 *   - manual-run modal:     empty  → omit  → inherit the auto-run config value
 *
 * When the smoke test is ON, the four knobs it overrides are disabled
 * (same semantics as the old workflow_dispatch input).
 */

import { FormField } from "./FormField";
import { Toggle } from "./Toggle";
import { LOG_LEVELS } from "@/lib/params";

export interface RunParamsFormValue {
  audio_count: string;
  clips_per_audio: string;
  clip_duration: string;
  recency_decay_minutes: string;
  category_cooldown: string;
  log_level: string;
  smoke_test: boolean;
}

export function valueFromParams(p: {
  audio_count?: number | null;
  clips_per_audio?: number | null;
  clip_duration?: number | null;
  recency_decay_minutes?: number | null;
  category_cooldown?: number | null;
  log_level?: string | null;
  smoke_test?: boolean | null;
}): RunParamsFormValue {
  const s = (v: number | null | undefined) =>
    v === null || v === undefined ? "" : String(v);
  return {
    audio_count: p.audio_count != null ? String(p.audio_count) : "1",
    clips_per_audio: s(p.clips_per_audio),
    clip_duration: s(p.clip_duration),
    recency_decay_minutes: s(p.recency_decay_minutes),
    category_cooldown: s(p.category_cooldown),
    log_level: p.log_level || "INFO",
    smoke_test: p.smoke_test === true,
  };
}

export function RunParamsForm({
  value,
  onChange,
  disabled,
  /** Shown under empty fields. */
  emptyHint = "pipeline default",
}: {
  value: RunParamsFormValue;
  onChange: (next: RunParamsFormValue) => void;
  disabled?: boolean;
  emptyHint?: string;
}) {
  const set = (patch: Partial<RunParamsFormValue>) => onChange({ ...value, ...patch });
  const smoke = value.smoke_test;

  return (
    <div className="grid grid-cols-2 md:grid-cols-3 gap-x-8 gap-y-2">
      <FormField
        label="Audios per run"
        hint="how many distinct audios to process"
      >
        <input
          type="number" min={1} step={1}
          className="field-input num disabled:opacity-50"
          value={value.audio_count}
          disabled={disabled || smoke}
          onChange={(e) => set({ audio_count: e.target.value })}
        />
      </FormField>

      <FormField
        label="Clips per audio"
        hint={value.clips_per_audio === "" ? emptyHint : undefined}
      >
        <input
          type="number" min={1} step={1}
          className="field-input num disabled:opacity-50"
          value={value.clips_per_audio}
          disabled={disabled || smoke}
          onChange={(e) => set({ clips_per_audio: e.target.value })}
        />
      </FormField>

      <FormField
        label="Clip duration (s)"
        hint={value.clip_duration === "" ? emptyHint : undefined}
      >
        <input
          type="number" min={1} step={1}
          className="field-input num disabled:opacity-50"
          value={value.clip_duration}
          disabled={disabled || smoke}
          onChange={(e) => set({ clip_duration: e.target.value })}
        />
      </FormField>

      <FormField
        label="Recency decay (min)"
        hint={value.recency_decay_minutes === "" ? emptyHint : undefined}
      >
        <input
          type="number" min={1} step={1}
          className="field-input num disabled:opacity-50"
          value={value.recency_decay_minutes}
          disabled={disabled || smoke}
          onChange={(e) => set({ recency_decay_minutes: e.target.value })}
        />
      </FormField>

      <FormField
        label="Category cooldown"
        hint={value.category_cooldown === "" ? `${emptyHint} (0 disables)` : "0 disables the cooldown"}
      >
        <input
          type="number" min={0} step={1}
          className="field-input num disabled:opacity-50"
          value={value.category_cooldown}
          disabled={disabled}
          onChange={(e) => set({ category_cooldown: e.target.value })}
        />
      </FormField>

      <FormField label="Log level" hint="pipeline log verbosity">
        <select
          className="field-input num disabled:opacity-50 bg-transparent"
          value={value.log_level}
          disabled={disabled}
          onChange={(e) => set({ log_level: e.target.value })}
        >
          {LOG_LEVELS.map((l) => (
            <option key={l} value={l}>{l}</option>
          ))}
        </select>
      </FormField>

      <div className="col-span-2 md:col-span-3 hairline-t pt-5 mt-2">
        <div className="flex items-center justify-between gap-6 flex-wrap">
          <div>
            <div className="eyebrow mb-2">SMOKE TEST</div>
            <p className="text-2xs text-mute leading-tight">
              Quick end-to-end check: 1 audio · 1 clip · 15s · fast recency
              decay. Overrides the four knobs above.
            </p>
          </div>
          <Toggle
            on={value.smoke_test}
            onToggle={(next) => set({ smoke_test: next })}
            disabled={disabled}
            labelOn="SMOKE"
            labelOff="OFF"
          />
        </div>
      </div>
    </div>
  );
}
