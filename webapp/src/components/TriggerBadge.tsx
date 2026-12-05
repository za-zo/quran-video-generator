/**
 * TriggerBadge — where a run came from: AUTO (scheduler), MANUAL
 * (operator, from the webapp) or GITHUB (legacy GitHub Actions runs).
 */

const TRIGGER_STYLES: Record<string, { label: string; text: string }> = {
  auto: { label: "AUTO", text: "text-accent" },
  manual: { label: "MANUAL", text: "text-inkSoft" },
  github: { label: "GITHUB", text: "text-mute" },
};

export function TriggerBadge({ trigger }: { trigger?: string | null }) {
  const t = TRIGGER_STYLES[trigger ?? "github"] ?? TRIGGER_STYLES.github;
  return (
    <span
      className={`inline-flex items-center gap-1.5 font-mono text-2xs uppercase tracking-wide-2 ${t.text}`}
    >
      <span className="inline-block w-1 h-[1px] bg-current" aria-hidden />
      {t.label}
    </span>
  );
}
