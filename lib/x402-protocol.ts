import { createHash, createPublicKey, verify as verifySignature } from "node:crypto"
import { Keypair, StrKey } from "@stellar/stellar-sdk"

export const X402_DOMAIN = "PHASE_X402_INVOICE_V1\0"
export const X402_NETWORK = "stellar-testnet"
export const X402_SCHEME = "exact"
export const X402_EXPIRY_SECONDS = 600

export type CanonicalX402Invoice = {
  invoiceId: string
  invoiceKind: "official" | "legacy"
  amount: string
  token: string
  payer: string
  collection: string
  expiresAt: number
}

export type InvoiceValidation = { ok: true; invoice: CanonicalX402Invoice } | { ok: false; reason: X402RejectReason }
export type X402RejectReason =
  | "invalid_invoice"
  | "expired_invoice"
  | "signature_mismatch"
  | "replay_attempt"
  | "malformed_envelope"
  | "unsupported_scheme"
  | "contract_rejection"
  | "upstream_rpc_failure"

const MAX_U32 = 0xffff_ffffn
const MAX_I128 = (1n << 127n) - 1n
const MAX_U64 = (1n << 64n) - 1n

function asCanonicalInteger(value: unknown, min: bigint, max: bigint): string | null {
  const raw = typeof value === "number" && Number.isSafeInteger(value) ? String(value) : typeof value === "string" ? value : ""
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) return null
  try {
    const parsed = BigInt(raw)
    return parsed >= min && parsed <= max ? parsed.toString(10) : null
  } catch {
    return null
  }
}

function normalizeInvoiceId(value: unknown): { id: string; kind: "official" | "legacy" } | null {
  if (typeof value !== "string") return null
  const match = /^(inv_|forge_)([1-9][0-9]*)$/.exec(value)
  if (!match) return null
  const n = asCanonicalInteger(match[2], 1n, MAX_U32)
  if (!n || n !== match[2]) return null
  return { id: `${match[1]}${n}`, kind: match[1] === "inv_" ? "official" : "legacy" }
}

export function normalizeX402Invoice(input: unknown, nowSeconds = Math.floor(Date.now() / 1000)): InvoiceValidation {
  if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, reason: "invalid_invoice" }
  const raw = input as Record<string, unknown>
  const identity = normalizeInvoiceId(raw.invoiceId ?? raw.invoice ?? raw.id)
  const amount = asCanonicalInteger(raw.amount, 1n, MAX_I128)
  const collection = asCanonicalInteger(raw.collection, 0n, MAX_U64)
  const expiry = asCanonicalInteger(raw.expiresAt, 1n, MAX_U64)
  const token = typeof raw.token === "string" ? raw.token.trim() : ""
  const payer = typeof raw.payer === "string" ? raw.payer.trim() : ""
  if (!identity || !amount || collection === null || !expiry || !StrKey.isValidContract(token) || !StrKey.isValidEd25519PublicKey(payer)) {
    return { ok: false, reason: "invalid_invoice" }
  }
  const expiresAt = Number(expiry)
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= nowSeconds) return { ok: false, reason: "expired_invoice" }
  if (expiresAt > nowSeconds + X402_EXPIRY_SECONDS) return { ok: false, reason: "invalid_invoice" }
  return {
    ok: true,
    invoice: {
      invoiceId: identity.id,
      invoiceKind: identity.kind,
      amount,
      token,
      payer,
      collection,
      expiresAt,
    },
  }
}

function encodeField(value: string): Buffer {
  const bytes = Buffer.from(value, "utf8")
  if (bytes.length > 0xffff_ffff) throw new RangeError("x402 field too long")
  const prefix = Buffer.allocUnsafe(4)
  prefix.writeUInt32BE(bytes.length)
  return Buffer.concat([prefix, bytes])
}

/**
 * Canonical bytes: UTF-8 `PHASE_X402_INVOICE_V1\0`, then six fields in order
 * (invoiceId, amount stroops, token contract strkey, payer account strkey,
 * collection id, expiresAt unix seconds), each encoded as uint32-big-endian
 * byte length followed by exact UTF-8 bytes. No JSON or locale formatting.
 */
export function canonicalX402InvoiceBytes(invoice: CanonicalX402Invoice): Buffer {
  return Buffer.concat([
    Buffer.from(X402_DOMAIN, "utf8"),
    encodeField(invoice.invoiceId),
    encodeField(invoice.amount),
    encodeField(invoice.token),
    encodeField(invoice.payer),
    encodeField(invoice.collection),
    encodeField(String(invoice.expiresAt)),
  ])
}

export function x402InvoiceDigest(invoice: CanonicalX402Invoice): Buffer {
  return createHash("sha256").update(canonicalX402InvoiceBytes(invoice)).digest()
}

export function x402InvoiceNullifier(invoice: CanonicalX402Invoice): string {
  return x402InvoiceDigest(invoice).toString("hex")
}

export function verifyFacilitatorAuthorization(
  invoice: CanonicalX402Invoice,
  signatureBase64: unknown,
  facilitatorPublicKey: string | undefined,
): boolean {
  if (typeof signatureBase64 !== "string" || !facilitatorPublicKey) return false
  let publicKey: Buffer
  let signature: Buffer
  try {
    publicKey = StrKey.decodeEd25519PublicKey(facilitatorPublicKey.trim())
    signature = Buffer.from(signatureBase64, "base64")
    if (signature.length !== 64 || signature.toString("base64") !== signatureBase64) return false
  } catch {
    return false
  }
  const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex")
  const key = createPublicKey({ key: Buffer.concat([spkiPrefix, publicKey]), format: "der", type: "spki" })
  return verifySignature(null, x402InvoiceDigest(invoice), key, signature)
}

/** Server-side facilitator signature only; never used to sign a user's transaction. */
export function signX402InvoiceAsFacilitator(invoice: CanonicalX402Invoice, secret: string): { publicKey: string; signature: string } {
  const keypair = Keypair.fromSecret(secret)
  return {
    publicKey: keypair.publicKey(),
    signature: Buffer.from(keypair.sign(x402InvoiceDigest(invoice))).toString("base64"),
  }
}

export function safeParseAmountToU32(value: unknown): number | null {
  const parsed = asCanonicalInteger(value, 0n, MAX_U32)
  return parsed === null ? null : Number(parsed)
}

export function canonicalizeX402Network(value: unknown): boolean {
  return value === X402_NETWORK || value === "stellar:testnet"
}

export function invoiceSignatureExpiry(invoice: CanonicalX402Invoice, cacheTtlMs: number, nowMs = Date.now()): number {
  return Math.max(0, Math.min(cacheTtlMs, invoice.expiresAt * 1000 - nowMs))
}
