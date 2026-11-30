export function getSelectionActionClassName(options: { active?: boolean; disabled?: boolean } = {}) {
  const { active = false, disabled = false } = options;
  const base = "inline-flex min-h-10 items-center justify-center gap-1.5 rounded-full border px-3.5 py-2 text-sm font-medium transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-300/45";

  if (disabled) {
    return `${base} cursor-not-allowed border-white/[0.08] bg-white/[0.04] text-white/35 disabled:opacity-40`;
  }

  if (active) {
    return `${base} border-purple-300/35 bg-purple-500/[0.18] text-purple-100 ring-1 ring-purple-300/25`;
  }

  return `${base} border-white/[0.1] bg-white/[0.06] text-white/78 hover:-translate-y-0.5 hover:border-purple-300/25 hover:bg-purple-500/[0.12] hover:text-white hover:shadow-[0_8px_22px_rgba(139,92,246,0.12)]`;
}
