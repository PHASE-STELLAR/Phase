import { NextRequest } from "next/server"
import { createApiRequestContext } from "@/lib/api-observability"
import { getSignal, getSignalVersionHistory } from "@/lib/signal-store"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/**
 * Append-only signal lore history. Every accepted edit snapshots the previous
 * title/body in `signal_versions` before the CAS update, so the full history is
 * available rather than a truncated tail.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const api = createApiRequestContext(request, "/api/signals/[id]/history")
  const { id } = await params
  const signal = await getSignal(id)
  if (!signal) {
    return api.json(
      { error: "Signal not found" },
      { status: 404, event: "signals.history.not_found", metadata: { signal_id: id } },
    )
  }
  const versions = await getSignalVersionHistory(id)
  return api.json(
    {
      signal_id: id,
      current_version: signal.version,
      versions,
    },
    {
      status: 200,
      event: "signals.history.ok",
      metadata: { signal_id: id, count: versions.length },
    },
  )
}
