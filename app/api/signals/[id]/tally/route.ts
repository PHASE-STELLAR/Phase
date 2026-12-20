import { NextResponse } from "next/server"
import { getSignal } from "@/lib/signal-store"
import { tallyPollSignal } from "@/lib/poll-tally"
import { isFeatureEnabled } from "@/lib/feature-flags"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/**
 * Read-only weighted tally for a poll (#609).
 *
 * No balance source exists yet, so the snapshot gives every voter weight 1 under
 * the one_wallet strategy. Delegations and quorum are not stored yet and are
 * left empty. The response is computed on the server and never takes weights
 * from the client.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!isFeatureEnabled("phase-90")) {
    return NextResponse.json({ error: "Polls are disabled" }, { status: 404 })
  }
  const { id } = await params
  const signal = await getSignal(id)
  if (!signal || !signal.poll) {
    return NextResponse.json({ error: "Poll not found" }, { status: 404 })
  }

  const voters = new Set(signal.poll.options.flatMap((option) => option.voters))
  const snapshot = {
    ledger: 0,
    takenAt: Date.now(),
    balances: Object.fromEntries([...voters].map((wallet) => [wallet, "1"])),
  }
  const tally = tallyPollSignal(signal, { snapshot, strategy: "one_wallet" })
  return NextResponse.json({ tally })
}
