import { NextRequest, NextResponse } from "next/server"
import { REQUIRED_AMOUNT, tokenContractIdForServer } from "@/lib/phase-protocol"
import { isFeatureEnabled } from "@/lib/feature-flags"

export const dynamic = 'force-dynamic'

const PHASE_LIQ_TOKEN_CONTRACT = tokenContractIdForServer()

const X402_NETWORK = "stellar:testnet"

function facilitatorUrl(request: NextRequest): string {
  const configured = process.env.X402_FACILITATOR_URL?.trim()
  if (configured) return configured
  return `${request.nextUrl.origin}/api/x402`
}

export async function GET(request: NextRequest) {
  const facilitator = facilitatorUrl(request)
  const facilitatorV1Enabled = isFeatureEnabled("phase-373") && isFeatureEnabled("phase-374")
  return NextResponse.json({
    protocol: "x402",
    version: "2",
    network: X402_NETWORK,
    facilitator,
    endpoints: {
      verify: `${facilitator}/verify`,
      settle: `${facilitator}/settle`,
      supported: `${facilitator}/supported`,
    },
    schemes: facilitatorV1Enabled ? [{ scheme: "exact", network: "stellar-testnet", maxTimeoutSeconds: 600, asset: PHASE_LIQ_TOKEN_CONTRACT }] : [],
    capabilities: facilitatorV1Enabled ? ["canonical-invoice-v1", "ed25519-facilitator-auth", "replay-safe-settlement"] : [],
    assets: [
      {
        token_contract: PHASE_LIQ_TOKEN_CONTRACT,
        amount: Number.parseInt(REQUIRED_AMOUNT, 10),
        decimals: 7,
      },
    ],
  })
}
