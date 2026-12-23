import { NextRequest, NextResponse } from "next/server"
import {
  PHASER_LIQ_SYMBOL,
  phaseProtocolContractIdForServer,
  REQUIRED_AMOUNT,
  stroopsToLiqDisplay,
  tokenContractIdForServer,
} from "@/lib/phase-protocol"
import { resolveForgeRequiredAmountStroops } from "@/lib/experiments"
import { isDecimalAmountParsingEnabled, meetsRequiredStroops } from "@/lib/decimal-amount"
import { isFeatureEnabled } from "@/lib/feature-flags"
import { getPhaseProtocolFacilitatorFromChain, getSecureX402InvoiceFromChain } from "@/lib/phase-protocol"
import { normalizeX402Invoice, signX402InvoiceAsFacilitator } from "@/lib/x402-protocol"
import { quarantineX402Attempt } from "@/lib/x402-quarantine"

export const dynamic = 'force-dynamic'

const PHASE_PROTOCOL_CONTRACT = phaseProtocolContractIdForServer()
const PHASE_LIQ_TOKEN_CONTRACT = tokenContractIdForServer()

const X402_NETWORK = "stellar:testnet"

function localShimEnabled(): boolean {
  return process.env.X402_LOCAL_SHIM_ENABLED?.trim().toLowerCase() === "true"
}

type LocalX402Token = {
  invoice?: string
  amount?: number | string
  token?: string
  network?: string
  resource?: string
  user_address?: string
  contract_id?: string
}

function parseRequiredAmount(amountStroops: string = REQUIRED_AMOUNT): number {
  const parsed = Number.parseInt(amountStroops, 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function facilitatorUrl(request: NextRequest): string {
  const configured = process.env.X402_FACILITATOR_URL?.trim()
  if (configured) return configured
  return `${request.nextUrl.origin}/api/x402`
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
  return Boolean(payload.invoice) && Number.isFinite(amount) && amount >= parseRequiredAmount(requiredStroops)
}

export async function GET(request: NextRequest) {
  if (!localShimEnabled()) {
    return NextResponse.json({ error: "x402 local shim disabled" }, { status: 503 })
  }
  const authHeader = request.headers.get("authorization")
  const facilitator = facilitatorUrl(request)
  // Spike 612: variant-aware floor when a payer address is supplied; control otherwise.
  const payerAddress = request.nextUrl.searchParams.get("payer")?.trim() || undefined
  const requiredStroops = (await resolveForgeRequiredAmountStroops(payerAddress)).amountStroops

  if (authHeader && authHeader.startsWith("x402 ")) {
    const token = authHeader.replace("x402 ", "").trim()
    const payload = decodeX402Token(token)
    if (isSatisfiedPayment(payload, requiredStroops)) {
      return NextResponse.json({
        status: "success",
        data: {
          protected_content: "DECRYPTED_PROTOCOL_DATA",
          phase_id: Math.floor(Math.random() * 1000),
          message: "x402 payment accepted by local verifier",
        },
      })
    }
    return NextResponse.json({ error: "Invalid payment token" }, { status: 401 })
  }

  const challenge = {
    protocol: "x402",
    version: "2",
    network: X402_NETWORK,
    token: PHASE_LIQ_TOKEN_CONTRACT,
    contract_id: PHASE_PROTOCOL_CONTRACT,
    token_contract: PHASE_LIQ_TOKEN_CONTRACT,
    amount: parseRequiredAmount(requiredStroops),
    priceDisplay: `${stroopsToLiqDisplay(requiredStroops)} ${PHASER_LIQ_SYMBOL}`,
    facilitator,
    invoice: `inv_${Date.now()}`,
    resource: request.nextUrl.pathname,
  }

  const challengeBase64 = Buffer.from(JSON.stringify(challenge)).toString("base64")

  return NextResponse.json(
    {
      error: "Payment Required",
      message: "This protected resource requires x402 payment",
      challenge,
    },
    {
      status: 402,
      headers: {
        "WWW-Authenticate": `x402 token="${challengeBase64}", amount="${challenge.amount}", facilitator="${facilitator}", network="${X402_NETWORK}"`,
        "X-Required-Amount": requiredStroops,
        "X-Token-Address": PHASE_LIQ_TOKEN_CONTRACT,
        "X-Facilitator": facilitator,
        "X-X402-Network": X402_NETWORK,
      },
    }
  )
}

export async function POST(request: NextRequest) {
  if (isFeatureEnabled("phase-373")) return authorizeCanonicalInvoice(request)
  if (!localShimEnabled()) {
    return NextResponse.json({ error: "x402 local shim disabled" }, { status: 503 })
  }
  try {
    const facilitator = facilitatorUrl(request)
    const body = await request.json()
    const { payment_token, user_address } = body as {
      payment_token?: string
      user_address?: string
    }

    if (!payment_token || !user_address) {
      return NextResponse.json(
        { error: "Missing payment_token or user_address" },
        { status: 400 }
      )
    }

    const payload = decodeX402Token(payment_token)
    const requiredStroops = (await resolveForgeRequiredAmountStroops(user_address)).amountStroops
    if (!payload || !isSatisfiedPayment(payload, requiredStroops)) {
      return NextResponse.json({ error: "Invalid or insufficient x402 payment token" }, { status: 401 })
    }

    return NextResponse.json({
      status: "payment_received",
      invoice_id: payload.invoice,
      amount: payload.amount,
      payer: user_address,
      verified: true,
      network: payload.network || X402_NETWORK,
      facilitator,
    })
  } catch {
    return NextResponse.json(
      { error: "Invalid request body" },
      { status: 400 }
    )
  }
}

async function authorizeCanonicalInvoice(request: NextRequest): Promise<NextResponse> {
  let body: { invoice?: unknown }
  try { body = await request.json() as { invoice?: unknown } } catch {
    return NextResponse.json({ authorized: false, code: "MALFORMED_ENVELOPE" }, { status: 400 })
  }
  const normalized = normalizeX402Invoice(body.invoice)
  if (!normalized.ok || normalized.invoice.invoiceKind !== "official") {
    try { await quarantineX402Attempt(normalized.ok ? "invalid_invoice" : normalized.reason, body) } catch { /* rejection stands */ }
    return NextResponse.json({ authorized: false, code: "INVALID_INVOICE" }, { status: 422 })
  }
  const invoice = normalized.invoice
  const invoiceNumber = Number(invoice.invoiceId.slice(4))
  const stored = await getSecureX402InvoiceFromChain(invoiceNumber)
  if (!stored || stored.state !== 0 || stored.invoiceId !== invoiceNumber || stored.amount !== invoice.amount
    || stored.token !== invoice.token || stored.payer !== invoice.payer || stored.collection !== invoice.collection
    || stored.expiresAt !== invoice.expiresAt) {
    const reason = stored && stored.expiresAt <= Math.floor(Date.now() / 1000) ? "expired_invoice" : "invalid_invoice"
    try { await quarantineX402Attempt(reason, body) } catch { /* rejection stands */ }
    return NextResponse.json({ authorized: false, code: reason.toUpperCase() }, { status: 409 })
  }
  const configuredFacilitator = await getPhaseProtocolFacilitatorFromChain()
  const secret = process.env.X402_FACILITATOR_SECRET?.trim()
  if (!configuredFacilitator || !secret) return NextResponse.json({ authorized: false, code: "FACILITATOR_UNAVAILABLE" }, { status: 503 })
  let signed: ReturnType<typeof signX402InvoiceAsFacilitator>
  try { signed = signX402InvoiceAsFacilitator(invoice, secret) } catch {
    return NextResponse.json({ authorized: false, code: "FACILITATOR_UNAVAILABLE" }, { status: 503 })
  }
  if (signed.publicKey !== configuredFacilitator) {
    return NextResponse.json({ authorized: false, code: "FACILITATOR_KEY_MISMATCH" }, { status: 503 })
  }
  return NextResponse.json({ authorized: true, state: "authorized", invoiceId: invoice.invoiceId, signature: signed.signature, expiresAt: invoice.expiresAt }, { status: 200 })
}

// ── Spike 674 note: 402 challenge amounts stay REQUIRED_AMOUNT-based; per-payee fan-out is
// a settle-time concern (see settle/route.ts + recordCollabSplits). No challenge change.
