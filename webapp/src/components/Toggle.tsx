"use client";

/**
 * Toggle — minimal archival switch. A hairline track with a sliding knob:
 * oxblood when ON, muted when OFF. No glow, no bounce.
 */

export function Toggle({
  on,
  onToggle,
  disabled,
  labelOn = "ON",
  labelOff = "OFF",
}: {
  on: boolean;
  onToggle: (next: boolean) => void;
  disabled?: boolean;
  labelOn?: string;
  labelOff?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={on ? labelOn : labelOff}
      disabled={disabled}
      onClick={() => onToggle(!on)}
      className="inline-flex items-center gap-3 disabled:opacity-50 disabled:cursor-not-allowed group"
    >
      <span
        className={`relative w-12 h-6 hairline-all transition-colors ${
          on ? "bg-success/15" : "bg-paperRaised"
        }`}
      >
        <span
          className={`absolute top-[3px] left-[3px] w-[17px] h-[17px] rounded-full transition-all duration-150 ${
            on ? "translate-x-[22px] bg-success" : "bg-mute"
          }`}
          aria-hidden
        />
      </span>
      <span
        className={`font-mono text-2xs uppercase tracking-wide-2 transition-colors ${
          on ? "text-success" : "text-mute"
        }`}
      >
        {on ? labelOn : labelOff}
      </span>
    </button>
  );
}
