/** Edge-safe flag evaluation (no node: imports). */
export function isTruthyFlagValue(v: string | undefined): boolean {
  if (!v) return false
  const s = v.trim().toLowerCase()
  return s === "1" || s === "true" || s === "yes" || s === "on"
}
