export function getSelectionActionClassName(options: { active?: boolean; disabled?: boolean } = {}) {
  const { active = false, disabled = false } = options;
  const base = "min-h-9! whitespace-nowrap font-medium focus-visible:ring-2 focus-visible:ring-purple-300/45";

  if (disabled) {
    return `${base} cursor-not-allowed border-white/[0.08] bg-white/[0.04] text-white/35 disabled:opacity-40`;
  }

  if (active) {
    return `${base} border-purple-300/35 bg-purple-500/[0.18] text-purple-100 ring-1 ring-purple-300/25`;
  }

  return `${base} hover:border-purple-300/25`;
}
