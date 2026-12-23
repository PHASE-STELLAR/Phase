import { NextRequest } from "next/server"
import { getSignalEditHistory, isPhase82Enabled } from "@/lib/signal-store"
import { createApiRequestContext } from "@/lib/api-observability"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const api = createApiRequestContext(request, "/api/signals/[id]/history")
  const { id } = await params

  if (!isPhase82Enabled()) {
    return api.json({ error: "Edit history disabled (phase-82 flag off)" }, { status: 404, event: "signals.history.disabled" })
  }

  const rawSince = request.nextUrl.searchParams.get("since")
  const rawLimit = request.nextUrl.searchParams.get("limit")
  const since = rawSince === null ? 0 : Number(rawSince)
  const limit = rawLimit === null ? 50 : Number(rawLimit)
  if (!Number.isInteger(since) || since < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    return api.json(
      { error: "since must be a non-negative version and limit must be between 1 and 100" },
      { status: 400, event: "signals.history.invalid_pagination" },
    )
  }

  try {
    const history = await getSignalEditHistory(id, { sinceVersion: since, limit })
    if (!history) {
      return api.json({ error: "Signal not found" }, { status: 404, event: "signals.history.signal_missing", metadata: { signal_id: id } })
    }
    return api.json(
      {
        signalId: id,
        versions: history.versions,
        diffs: history.diffs,
        has_more: history.hasMore,
        next_since: history.nextSince,
        current_version: history.currentVersion,
      },
      { event: "signals.history.loaded", metadata: { signal_id: id, version_count: history.versions.length, has_more: history.hasMore } },
    )
  } catch (error) {
    return api.errorJson(error, 500, "signals.history.load_failed")
  }
}
