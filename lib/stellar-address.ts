import { Account, MuxedAccount, StrKey } from "@stellar/stellar-sdk"

/**
 * Unified Stellar address handling (CAP-27 muxed accounts).
 *
 * - `G...` Ed25519 account: used as-is everywhere.
 * - `M...` muxed account: the exact address (and its 64-bit `muxedId`) is kept
 *   for Classic Horizon operations; only Soroban `Address` / Horizon
 *   `/accounts/:id` lookups use the derived base `G...`.
 * - `C...` contract: Soroban-only, never a Classic payment destination.
 *
 * Client-safe: no `node:*` imports.
 */

export type ParsedStellarAddress =
  | { kind: "account"; address: string; baseAccount: string; muxedId: null }
  | { kind: "muxed"; address: string; baseAccount: string; muxedId: string }
  | { kind: "contract"; address: string; baseAccount: null; muxedId: null }

export function parseStellarAddress(raw: string | null | undefined): ParsedStellarAddress | null {
  const address = raw?.trim().toUpperCase() ?? ""
  if (!address) return null
  if (StrKey.isValidEd25519PublicKey(address)) {
    return { kind: "account", address, baseAccount: address, muxedId: null }
  }
  if (StrKey.isValidMed25519PublicKey(address)) {
    const muxed = MuxedAccount.fromAddress(address, "0")
    return { kind: "muxed", address, baseAccount: muxed.baseAccount().accountId(), muxedId: muxed.id() }
  }
  if (StrKey.isValidContract(address)) {
    return { kind: "contract", address, baseAccount: null, muxedId: null }
  }
  return null
}

/** A `G...` or `M...` address that can receive a Classic payment. */
export function parseClassicAccountAddress(
  raw: string | null | undefined,
): Exclude<ParsedStellarAddress, { kind: "contract" }> | null {
  const parsed = parseStellarAddress(raw)
  return parsed && parsed.kind !== "contract" ? parsed : null
}

/** Base `G...` for identity comparison; falls back to the trimmed upper-cased input. */
export function comparableStellarAccountG(raw: string): string {
  const t = raw.trim()
  if (!t) return ""
  return parseStellarAddress(t)?.baseAccount ?? t.toUpperCase()
}

/** Encode a base `G...` plus a 64-bit id as an `M...` muxed address. */
export function muxedAddressFor(baseAccount: string, muxedId: string | bigint): string {
  if (!StrKey.isValidEd25519PublicKey(baseAccount)) throw new Error("baseAccount must be a G... address.")
  const id = BigInt(muxedId)
  if (id < 0n || id > 0xffffffffffffffffn) throw new Error("muxedId must be an unsigned 64-bit integer.")
  return new MuxedAccount(new Account(baseAccount, "0"), id.toString()).accountId()
}
