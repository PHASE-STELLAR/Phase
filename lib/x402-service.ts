import {
  getPhaseProtocolFacilitatorFromChain,
  getSecureX402InvoiceFromChain,
} from "@/lib/phase-protocol"
import { verifyOfficialPaymentEnvelope } from "@/lib/forge/payment-verifier"
import { getX402SettlementState } from "@/lib/settlement-store"
import {
  normalizeX402Invoice,
  verifyFacilitatorAuthorization,
  type CanonicalX402Invoice,
  type X402RejectReason,
} from "@/lib/x402-protocol"

export type X402AuthorizationInput = {
  invoice: unknown
  facilitatorSignature: unknown
  paymentHeader: unknown
}

export type X402AuthorizationResult =
  | { ok: true; invoice: CanonicalX402Invoice; state: "verified"; existing?: { state: "pending" | "settled"; txHash?: string } }
  | { ok: false; reason: X402RejectReason; status: 400 | 401 | 409 | 422 | 503; invoice?: CanonicalX402Invoice; txHash?: string }

export async function verifyX402Authorization(input: X402AuthorizationInput, origin: string, allowReplayForReconciliation = false): Promise<X402AuthorizationResult> {
  const normalized = normalizeX402Invoice(input.invoice)
  if (!normalized.ok || normalized.invoice.invoiceKind !== "official") {
    return { ok: false, reason: normalized.ok ? "invalid_invoice" : normalized.reason, status: 422 }
  }
  const invoice = normalized.invoice
  const invoiceNumber = Number(invoice.invoiceId.slice(4))
  const onChain = await getSecureX402InvoiceFromChain(invoiceNumber)
  if (!onChain) return { ok: false, reason: "upstream_rpc_failure", status: 503, invoice }
  const fieldsMatch = onChain.invoiceId === invoiceNumber && onChain.amount === invoice.amount
    && onChain.token === invoice.token && onChain.payer === invoice.payer
    && onChain.collection === invoice.collection && onChain.expiresAt === invoice.expiresAt
  if (!fieldsMatch || onChain.state !== 1) {
    if (fieldsMatch && onChain.state === 2 && allowReplayForReconciliation) {
      return { ok: true, invoice, state: "verified", existing: { state: "settled" } }
    }
    return { ok: false, reason: onChain.expiresAt <= Math.floor(Date.now() / 1000) ? "expired_invoice" : "invalid_invoice", status: 409, invoice }
  }
  const facilitator = await getPhaseProtocolFacilitatorFromChain()
  if (!facilitator) return { ok: false, reason: "upstream_rpc_failure", status: 503, invoice }
  if (!verifyFacilitatorAuthorization(invoice, input.facilitatorSignature, facilitator)) {
    return { ok: false, reason: "signature_mismatch", status: 401, invoice }
  }
  if (typeof input.paymentHeader !== "string" || input.paymentHeader.length === 0) {
    return { ok: false, reason: "malformed_envelope", status: 400, invoice }
  }
  const requirements = {
    scheme: "exact",
    network: "stellar-testnet",
    maxAmountRequired: invoice.amount,
    resource: `${origin}/api/forge-agent`,
    description: "PHASE x402 exact payment",
    mimeType: "application/json",
    payTo: invoice.payer,
    maxTimeoutSeconds: 600,
    asset: invoice.token,
    extra: { phaseInvoiceId: invoice.invoiceId, collection: invoice.collection, expiresAt: invoice.expiresAt },
  }
  if (!(await verifyOfficialPaymentEnvelope(input.paymentHeader, requirements))) {
    return { ok: false, reason: "signature_mismatch", status: 401, invoice }
  }
  const state = await getX402SettlementState(invoice)
  if (state.state !== "unused") {
    if (!allowReplayForReconciliation) return { ok: false, reason: "replay_attempt", status: 409, invoice, txHash: state.txHash }
    return { ok: true, invoice, state: "verified", existing: { state: state.state, txHash: state.txHash } }
  }
  return { ok: true, invoice, state: "verified" }
}
