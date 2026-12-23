import { complianceGate } from "@/lib/compliance"
import { isFeatureEnabled } from "@/lib/feature-flags"
import { NextRequest, NextResponse } from "next/server"
import { getSecureX402InvoiceFromChain, REQUIRED_AMOUNT, tokenContractIdForServer } from "@/lib/phase-protocol"
import { resolveForgeRequiredAmountStroops } from "@/lib/experiments"
import { isDecimalAmountParsingEnabled, meetsRequiredStroops } from "@/lib/decimal-amount"
import { rpc } from "@stellar/stellar-sdk"
import { claimX402Settlement, markX402SettlementConfirmed, releaseX402SettlementAfterDefinitiveFailure } from "@/lib/settlement-store"
import { parseSignedSecureX402Settlement, verifySecureX402SettlementTx } from "@/lib/forge/payment-verifier"
import { verifyX402Authorization, type X402AuthorizationInput } from "@/lib/x402-service"
import { quarantineX402Attempt } from "@/lib/x402-quarantine"

export const dynamic = 'force-dynamic'

const PHASE_LIQ_TOKEN_CONTRACT = tokenContractIdForServer()

function localShimEnabled(): boolean {
  return process.env.X402_LOCAL_SHIM_ENABLED?.trim().toLowerCase() === "true"
}

type LocalX402Token = {
  invoice?: string
  amount?: number | string
  network?: string
}

function decodeX402Token(raw: string): LocalX402Token | null {
  try {
    const decoded = Buffer.from(raw, "base64").toString()
    const payload = JSON.parse(decoded) as LocalX402Token
    return payload && typeof payload === "object" ? payload : null
  } catch {
    return null
  }
}

function isSatisfiedPayment(payload: LocalX402Token | null, requiredStroops: string = REQUIRED_AMOUNT): boolean {
  if (!payload) return false
  if (isDecimalAmountParsingEnabled()) return Boolean(payload.invoice) && meetsRequiredStroops(payload.amount, requiredStroops)
  const amount = Number(payload.amount)
  const required = Number.parseInt(requiredStroops, 10)
  return Boolean(payload.invoice) && Number.isFinite(amount) && Number.isFinite(required) && amount >= required
}

export async function POST(request: NextRequest) {
  if (isFeatureEnabled("phase-373") && isFeatureEnabled("phase-374")) return settleFacilitatedX402(request)
  if (isFeatureEnabled("phase-176") && process.env.PHASE_KYC_MODE === "live") {
    return NextResponse.json({ code: "DEMO_SHIM_FORBIDDEN" }, { status: 503 })
  }
  if (!localShimEnabled()) {
    return NextResponse.json({ error: "x402 local shim disabled" }, { status: 503 })
  }
  try {
    const body = (await request.json()) as { payment_token?: string; user_address?: string }
    const token = body.payment_token?.trim()
    const user = body.user_address?.trim()
    if (!token || !user) {
      return NextResponse.json({ error: "Missing payment_token or user_address" }, { status: 400 })
    }

    const payload = decodeX402Token(token)
    // Spike 612: variant-aware floor for the settling payer; control otherwise.
    const requiredStroops = (await resolveForgeRequiredAmountStroops(user)).amountStroops
    const block = await complianceGate(body.user_address ?? "", String(payload?.amount ?? ""), "x402")
    if (block) return block
    if (!isSatisfiedPayment(payload, requiredStroops)) {
      return NextResponse.json({ error: "Invalid or insufficient x402 payment token" }, { status: 401 })
    }

    return NextResponse.json({
      settled: true,
      invoice: payload?.invoice ?? null,
      amount: payload?.amount ?? null,
      payer: user,
      token_contract: PHASE_LIQ_TOKEN_CONTRACT,
      note: "Local settlement shim (demo compatibility)",
    })
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 })
  }
}

type SecureSettleBody = X402AuthorizationInput & { signedXdr?: unknown; txHash?: unknown }

async function settleFacilitatedX402(request: NextRequest): Promise<NextResponse> {
  let body: SecureSettleBody
  try { body = await request.json() as SecureSettleBody } catch {
    return NextResponse.json({ settled: false, code: "MALFORMED_ENVELOPE" }, { status: 400 })
  }
  const authorization = await verifyX402Authorization(body, request.nextUrl.origin, true)
  if (!authorization.ok) {
    try { await quarantineX402Attempt(authorization.reason, body) } catch { /* fail closed; quarantine is best-effort */ }
    return NextResponse.json({ settled: false, state: "failed", code: authorization.reason.toUpperCase() }, { status: authorization.status })
  }
  const invoice = authorization.invoice
  const invoiceNumber = Number(invoice.invoiceId.slice(4))
  const chainInvoice = await getSecureX402InvoiceFromChain(invoiceNumber)
  if (chainInvoice?.state === 2) {
    return NextResponse.json({ settled: true, state: "settled", authoritative: true, invoiceId: invoice.invoiceId, txHash: null }, { status: 200 })
  }
  const signedXdr = typeof body.signedXdr === "string" ? body.signedXdr : ""
  const parsed = parseSignedSecureX402Settlement(signedXdr, invoiceNumber, invoice.payer)
  if (!parsed) return NextResponse.json({ settled: false, state: "failed", code: "INVALID_SETTLEMENT_TRANSACTION" }, { status: 422 })
  if (typeof body.txHash === "string" && body.txHash.toLowerCase() !== parsed.txHash.toLowerCase()) {
    return NextResponse.json({ settled: false, state: "failed", code: "TX_HASH_MISMATCH" }, { status: 409 })
  }
  const claim = await claimX402Settlement(invoice, parsed.txHash)
  if (!claim.claimed) {
    if (claim.conflictingTx) return NextResponse.json({ settled: false, state: "conflict", txHash: claim.txHash }, { status: 409 })
    if (claim.status === "settled") {
      const current = await getSecureX402InvoiceFromChain(invoiceNumber)
      if (current?.state === 2 && claim.txHash?.toLowerCase() === parsed.txHash.toLowerCase()) {
        return NextResponse.json({ settled: true, state: "settled", authoritative: true, invoiceId: invoice.invoiceId, txHash: claim.txHash }, { status: 200 })
      }
      return NextResponse.json({ settled: false, state: "reconciliation_required" }, { status: 409 })
    }
    const reconciled = await verifySecureX402SettlementTx(claim.txHash ?? parsed.txHash, invoiceNumber, invoice.payer)
    if (reconciled === null) return NextResponse.json({ settled: false, state: "pending", retry: "reconcile", txHash: claim.txHash }, { status: 202 })
    if (reconciled && (await getSecureX402InvoiceFromChain(invoiceNumber))?.state === 2) {
      await markX402SettlementConfirmed(invoice, claim.txHash ?? parsed.txHash)
      return NextResponse.json({ settled: true, state: "settled", authoritative: true, invoiceId: invoice.invoiceId, txHash: claim.txHash ?? parsed.txHash }, { status: 200 })
    }
    if (!reconciled) {
      await releaseX402SettlementAfterDefinitiveFailure(invoice)
      return NextResponse.json({ settled: false, state: "failed", code: "TRANSACTION_REJECTED" }, { status: 422 })
    }
    return NextResponse.json({ settled: false, state: "reconciliation_required" }, { status: 409 })
  }

  const rpcUrl = new URL("/api/soroban-rpc", request.nextUrl.origin).toString()
  const server = new rpc.Server(rpcUrl, rpcUrl.startsWith("http://") ? { allowHttp: true } : undefined)
  let sent: Awaited<ReturnType<typeof server.sendTransaction>>
  try {
    sent = await server.sendTransaction(parsed.tx)
  } catch {
    return NextResponse.json({ settled: false, state: "pending", retry: "reconcile", txHash: parsed.txHash }, { status: 202, headers: { "Retry-After": "2" } })
  }
  if (sent.status === "ERROR") {
    await releaseX402SettlementAfterDefinitiveFailure(invoice)
    try { await quarantineX402Attempt("contract_rejection", { invoice: body.invoice, txHash: parsed.txHash }) } catch { /* rejected remains rejected */ }
    return NextResponse.json({ settled: false, state: "failed", code: "CONTRACT_REJECTION" }, { status: 422 })
  }
  const txHash = sent.hash || parsed.txHash
  const outcome = await verifySecureX402SettlementTx(txHash, invoiceNumber, invoice.payer)
  if (outcome === null) return NextResponse.json({ settled: false, state: "pending", retry: "reconcile", txHash }, { status: 202, headers: { "Retry-After": "2" } })
  if (!outcome || (await getSecureX402InvoiceFromChain(invoiceNumber))?.state !== 2) {
    if (!outcome) await releaseX402SettlementAfterDefinitiveFailure(invoice)
    return NextResponse.json({ settled: false, state: outcome ? "reconciliation_required" : "failed", code: outcome ? "CHAIN_STATE_UNCONFIRMED" : "TRANSACTION_REJECTED" }, { status: outcome ? 409 : 422 })
  }
  await markX402SettlementConfirmed(invoice, txHash)
  return NextResponse.json({ settled: true, state: "settled", authoritative: true, invoiceId: invoice.invoiceId, txHash }, { status: 200 })
}

// ── Spike 674 (flag-gated): N-way fan-out happens off-chain at accept/settle time via
// recordCollabSplits (see lib/market-store.ts). This shim still returns demo-settled; when
// phase-collab-splits is on, callers attach `split_payees` (sum bps <= 10000, dust → first
// payee) and idempotency stays txHash-based via markSettlementUsedIfUnused. No payout change
// when flag off.
