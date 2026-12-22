/**
 * Typed contract-error taxonomy — partial slice of spike 660 (issue #523).
 *
 * The SDK-facing error surface is currently the free-form
 * `parsePhaseContractErrorCode` / `humanizePhaseHostErrorMessage` pair. This
 * adds a typed, code-stable descriptor layer that mirrors the contract's
 * `PhaseError` discriminants 1:1 (with a stable `userMessageKey` and a
 * `retryable` hint), so a public consumer can branch on an enum instead of
 * matching strings.
 *
 * Scope: the contract `PhaseError` taxonomy + typed lookup. Horizon result
 * codes, JSON-RPC transport errors, retry/circuit policy, and dual-CJS/ESM
 * packaging remain spike 660 follow-ups.
 *
 * Feature flag: phase-161. Rollback: unset → callers keep using the existing
 * string helpers; this module stays inert (no persisted state).
 */

import { isFeatureEnabled } from "@/lib/feature-flags"
import { parsePhaseContractErrorCode } from "@/lib/phase-host-error"

export function isPhaseErrorTaxonomyEnabled(): boolean {
  return isFeatureEnabled("phase-161")
}

export type PhaseErrorDescriptor = {
  code: number
  discriminant: string
  /** Transient failures a caller may safely retry. */
  retryable: boolean
  /** Stable key into `lib/phase-copy.ts` for the user-facing message. */
  userMessageKey: string
}

const DISCRIMINANTS: Record<number, string> = {
  1: "AlreadyPhased",
  2: "InsufficientBalance",
  3: "TransferFailed",
  4: "UnauthorizedToken",
  5: "SettlementFailed",
  6: "InvalidInvoice",
  7: "InvalidCollection",
  8: "CreatorAlreadyHasCollection",
  9: "AmountBelowCollectionPrice",
  10: "InvalidCollectionMetadata",
  11: "NftNotFound",
  12: "NotNftOwner",
  13: "SelfTransfer",
  14: "UnauthorizedApprover",
  15: "NotApproved",
  16: "InvalidApproval",
  17: "InvalidOwnerTokenList",
  18: "CoinAlreadyRegistered",
  19: "CoinNotRegistered",
  20: "CoinNotVerified",
  21: "RewardAlreadyClaimed",
  22: "InvalidSplit",
  23: "TipBelowMinimum",
  24: "SelfDeal",
  25: "TipReplay",
  26: "EndowmentNotFound",
  27: "NothingToClaim",
  28: "EndowmentLocked",
  29: "EndowmentClosed",
  30: "DisputeOpen",
  31: "BondNotFound",
  32: "BondNotActive",
  33: "BondChallengeOpen",
  34: "BondLocked",
  35: "NotAuthorized",
  36: "InvalidAmount",
  37: "BondAlreadyPosted",
  38: "NoOpenChallenge",
  39: "InvalidSchedule",
  40: "TokenSoulbound",
  41: "AlreadyDelegated",
  42: "InvalidDelegation",
  43: "RentalSelfDeal",
  44: "InvalidRentalAmount",
  45: "EditionSupplyExhausted",
  46: "DropNotLive",
  47: "InvalidSplitPayees",
  48: "RaffleStateError",
  49: "RaffleGateError",
}

/** Discriminants that are transient (retry-safe) rather than caller errors. */
const RETRYABLE_CODES = new Set<number>([3, 5])

function userMessageKey(discriminant: string): string {
  const snake = discriminant.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase()
  return `phase.error.${snake}`
}

export const PHASE_ERROR_TAXONOMY: Record<number, PhaseErrorDescriptor> = Object.fromEntries(
  Object.entries(DISCRIMINANTS).map(([code, discriminant]) => {
    const numeric = Number(code)
    return [
      numeric,
      {
        code: numeric,
        discriminant,
        retryable: RETRYABLE_CODES.has(numeric),
        userMessageKey: userMessageKey(discriminant),
      } satisfies PhaseErrorDescriptor,
    ]
  }),
)

export function describePhaseErrorCode(code: number): PhaseErrorDescriptor | null {
  return PHASE_ERROR_TAXONOMY[code] ?? null
}

/**
 * Parse a raw host/RPC error into a typed descriptor. Returns `null` when the
 * input carries no recognizable PHASE contract code, so callers fall back to
 * their generic error path.
 */
export function mapPhaseContractError(raw: unknown): PhaseErrorDescriptor | null {
  const code = parsePhaseContractErrorCode(raw)
  if (code == null) return null
  return describePhaseErrorCode(code)
}

export const PHASE_ERROR_CODES: readonly number[] = Object.keys(PHASE_ERROR_TAXONOMY).map(Number)

export function phaseErrorTaxonomyRollbackNote(): string {
  return "Rollback phase-161: unset NEXT_PUBLIC_FEATURE_PHASE_161 / FEATURE_PHASE_161 or set 0/false and restart. No persisted state."
}

// ─── phase-214: transport errors mapped into the same descriptor shape ───────
//
// Transport codes live in a disjoint range (1000+) so the contract 1..39
// surface stays code-stable. `describePhaseErrorCode` / `PHASE_ERROR_CODES`
// deliberately remain contract-only for backwards compatibility.

export const TRANSPORT_ERROR_CODES = {
  RATE_LIMITED: 1001,
  UPSTREAM_5XX: 1002,
  TIMEOUT: 1003,
  NETWORK_UNREACHABLE: 1004,
} as const

export type TransportErrorCode = (typeof TRANSPORT_ERROR_CODES)[keyof typeof TRANSPORT_ERROR_CODES]

const TRANSPORT_DISCRIMINANTS: Record<number, string> = {
  [TRANSPORT_ERROR_CODES.RATE_LIMITED]: "TransportRateLimited",
  [TRANSPORT_ERROR_CODES.UPSTREAM_5XX]: "TransportUpstream5xx",
  [TRANSPORT_ERROR_CODES.TIMEOUT]: "TransportTimeout",
  [TRANSPORT_ERROR_CODES.NETWORK_UNREACHABLE]: "TransportNetworkUnreachable",
}

/** All transport codes are transient by definition; callers may retry them. */
const TRANSPORT_RETRYABLE = new Set<number>(Object.values(TRANSPORT_ERROR_CODES))

export const TRANSPORT_ERROR_TAXONOMY: Record<number, PhaseErrorDescriptor> =
  Object.fromEntries(
    Object.entries(TRANSPORT_DISCRIMINANTS).map(([code, discriminant]) => [
      Number(code),
      {
        code: Number(code),
        discriminant,
        retryable: TRANSPORT_RETRYABLE.has(Number(code)),
        userMessageKey: userMessageKey(discriminant),
      } satisfies PhaseErrorDescriptor,
    ]),
  )

// ─── phase-202: MCP surface codes (1100+, disjoint from contract and transport) ─

export const MCP_ERROR_CODES = {
  UNAUTHENTICATED: 1101,
  INVALID_INPUT: 1102,
  UNKNOWN_TOOL: 1103,
  INTERNAL: 1104,
} as const

export type McpErrorCode = (typeof MCP_ERROR_CODES)[keyof typeof MCP_ERROR_CODES]

const MCP_DISCRIMINANTS: Record<number, string> = {
  [MCP_ERROR_CODES.UNAUTHENTICATED]: "McpUnauthenticated",
  [MCP_ERROR_CODES.INVALID_INPUT]: "McpInvalidInput",
  [MCP_ERROR_CODES.UNKNOWN_TOOL]: "McpUnknownTool",
  [MCP_ERROR_CODES.INTERNAL]: "McpInternal",
}

export const MCP_ERROR_TAXONOMY: Record<number, PhaseErrorDescriptor> = Object.fromEntries(
  Object.entries(MCP_DISCRIMINANTS).map(([code, discriminant]) => [
    Number(code),
    {
      code: Number(code),
      discriminant,
      retryable: Number(code) === MCP_ERROR_CODES.INTERNAL,
      userMessageKey: userMessageKey(discriminant),
    } satisfies PhaseErrorDescriptor,
  ]),
)

/** Look up a code from the contract, transport or MCP taxonomy. */
export function describeAnyPhaseError(code: number): PhaseErrorDescriptor | null {
  return PHASE_ERROR_TAXONOMY[code] ?? TRANSPORT_ERROR_TAXONOMY[code] ?? MCP_ERROR_TAXONOMY[code] ?? DESTINATION_ERROR_TAXONOMY[code] ?? null
}

export function isPhase214Enabled(): boolean {
  return isFeatureEnabled("phase-214")
}

export function phase214RollbackNote(): string {
  return "Rollback phase-214: unset NEXT_PUBLIC_FEATURE_PHASE_214 / FEATURE_PHASE_214 or set 0/false and restart. Callers fall back to lib/phase-host-error.ts string helpers; no persisted state."
}

// ─── Classic payment destination errors (CAP-27 / SEP-0029) ──────────────────
//
// Disjoint 2000+ range. Raised pre-signing, so they are never retryable as-is:
// the caller must supply a memo or a muxed `M...` destination first.

export const DESTINATION_ERROR_CODES = {
  INVALID_DESTINATION: 2001,
  MEMO_REQUIRED: 2002,
  MEMO_INVALID: 2003,
} as const

export type DestinationErrorName = keyof typeof DESTINATION_ERROR_CODES

const DESTINATION_DISCRIMINANTS: Record<number, string> = {
  [DESTINATION_ERROR_CODES.INVALID_DESTINATION]: "DestinationInvalid",
  [DESTINATION_ERROR_CODES.MEMO_REQUIRED]: "DestinationMemoRequired",
  [DESTINATION_ERROR_CODES.MEMO_INVALID]: "DestinationMemoInvalid",
}

export const DESTINATION_ERROR_TAXONOMY: Record<number, PhaseErrorDescriptor> = Object.fromEntries(
  Object.entries(DESTINATION_DISCRIMINANTS).map(([code, discriminant]) => [
    Number(code),
    {
      code: Number(code),
      discriminant,
      retryable: false,
      userMessageKey: userMessageKey(discriminant),
    } satisfies PhaseErrorDescriptor,
  ]),
)

export function describeDestinationError(name: DestinationErrorName): PhaseErrorDescriptor {
  return DESTINATION_ERROR_TAXONOMY[DESTINATION_ERROR_CODES[name]]!
}

/** Typed pre-signing failure for a Classic payout / refund / withdrawal destination. */
export class ClassicDestinationError extends Error {
  readonly code: DestinationErrorName
  readonly descriptor: PhaseErrorDescriptor

  constructor(code: DestinationErrorName, message: string) {
    super(message)
    this.name = "ClassicDestinationError"
    this.code = code
    this.descriptor = describeDestinationError(code)
  }
}
