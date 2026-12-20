/**
 * Spike 560 core: dual-active versioned secrets.
 * A secret NAME has values in env vars NAME_V1, NAME_V2, ... Exactly one version signs
 * (the active version). Verification accepts the active version and any version still
 * listed as accepted, so rotation can overlap old and new values. Retirement is refused
 * while a version is still the signer or is the last accepted one.
 */
import { timingSafeEqual } from "node:crypto"

export type SecretVersion = { version: number; value: string }
export type RotationState = { active: number; accepted: number[] }

const VERSION_KEY = /^(.+)_V(\d+)$/

/** Reads every NAME_V<n> entry from the environment, sorted by version. */
export function readVersionedSecrets(name: string, env: Record<string, string | undefined>): SecretVersion[] {
  const out: SecretVersion[] = []
  for (const [key, value] of Object.entries(env)) {
    const m = VERSION_KEY.exec(key)
    if (!m || m[1] !== name || !value) continue
    out.push({ version: Number.parseInt(m[2], 10), value })
  }
  return out.sort((a, b) => a.version - b.version)
}

/** The value that signs new material. Throws if the active version is not configured. */
export function signingSecret(versions: SecretVersion[], state: RotationState): SecretVersion {
  const found = versions.find((v) => v.version === state.active)
  if (!found) throw new Error(`active secret version ${state.active} is not configured`)
  return found
}

/** Returns the version a presented value matches among accepted versions, or null. */
export function matchAcceptedVersion(
  presented: string,
  versions: SecretVersion[],
  state: RotationState,
): number | null {
  const presentedBuf = Buffer.from(presented, "utf8")
  for (const v of versions) {
    if (!state.accepted.includes(v.version)) continue
    const valueBuf = Buffer.from(v.value, "utf8")
    if (valueBuf.length === presentedBuf.length && timingSafeEqual(valueBuf, presentedBuf)) {
      return v.version
    }
  }
  return null
}

/**
 * Plans a retirement. Refuses to retire the signing version, and refuses to leave no
 * accepted version. Returns the next state.
 */
export function planRetirement(state: RotationState, retiring: number): RotationState {
  if (retiring === state.active) {
    throw new Error(`cannot retire active version ${retiring}; promote another version first`)
  }
  if (!state.accepted.includes(retiring)) {
    throw new Error(`version ${retiring} is not accepted`)
  }
  const accepted = state.accepted.filter((v) => v !== retiring)
  if (accepted.length === 0) throw new Error("cannot retire the last accepted version")
  return { active: state.active, accepted }
}

/** Promotes a new version to active and keeps the previous active accepted for overlap. */
export function planPromotion(state: RotationState, next: number): RotationState {
  if (next === state.active) return state
  const accepted = Array.from(new Set([...state.accepted, next, state.active])).sort((a, b) => a - b)
  return { active: next, accepted }
}
