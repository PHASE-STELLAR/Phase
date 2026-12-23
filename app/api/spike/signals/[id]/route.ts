import { NextRequest, NextResponse } from "next/server"
import { verifySignalSignature } from "@/lib/viewer-signature"
import {
  getSignalDocument,
  getSignalHistory,
  getSignalSpikePool,
  putSignalBody,
  SignalDocumentConflictError,
  SignalDocumentForbiddenError,
  SignalDocumentNotFoundError,
} from "@/lib/postgres-signal-spike"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

function isEnabled(): boolean {
  return process.env.NODE_ENV !== "production" && process.env.SIGNAL_SPIKE_API_ENABLED === "true"
}

function isFreshTimestamp(timestamp: number): boolean {
  return Math.abs(Date.now() - timestamp) <= 5 * 60 * 1000
}

function etag(version: number): string {
  return `"${version}"`
}

function parseVersion(value: string | null): number | null {
  if (!value) return null
  const match = /^(?:"([1-9]\d*)"|([1-9]\d*))$/.exec(value.trim())
  if (!match) return null
  const version = Number(match[1] ?? match[2])
  return Number.isSafeInteger(version) && version > 0 ? version : null
}

function parseSince(value: string): number | null {
  if (!/^(?:0|[1-9]\d*)$/.test(value.trim())) return null
  const version = Number(value)
  return Number.isSafeInteger(version) ? version : null
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  if (!isEnabled()) return NextResponse.json({ error: "Signal spike API is disabled" }, { status: 404 })
  const { id } = await params
  const db = getSignalSpikePool()
  const sinceRaw = request.nextUrl.searchParams.get("since")
  const limitRaw = request.nextUrl.searchParams.get("limit")
  const since = sinceRaw === null ? 0 : parseSince(sinceRaw)
  const limit = limitRaw === null ? 100 : Number(limitRaw)
  if (since === null || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    return NextResponse.json({ error: "since and limit must be valid positive versions/counts" }, { status: 400 })
  }

  try {
    const document = await getSignalDocument(db, id)
    if (!document) return NextResponse.json({ error: "Signal not found" }, { status: 404 })
    const history = await getSignalHistory(db, id, since, limit)
    return NextResponse.json(
      {
        document,
        history,
        next_since: history.at(-1)?.version ?? since,
        has_more: history.length === limit,
      },
      { headers: { ETag: etag(document.version) } },
    )
  } catch {
    return NextResponse.json({ error: "Signal lookup failed" }, { status: 500 })
  }
}

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  if (!isEnabled()) return NextResponse.json({ error: "Signal spike API is disabled" }, { status: 404 })
  const { id } = await params
  const expectedVersion = parseVersion(request.headers.get("if-match"))
  if (expectedVersion === null) {
    return NextResponse.json({ error: "A valid If-Match version is required" }, { status: 428 })
  }

  let payload: unknown
  try {
    payload = await request.json()
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 })
  }
  if (typeof payload !== "object" || payload === null) {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 })
  }
  const { body, wallet, signature, timestamp } = payload as {
    body?: unknown
    wallet?: unknown
    signature?: unknown
    timestamp?: unknown
  }
  if (typeof body !== "string" || typeof wallet !== "string" || typeof signature !== "string" ||
      typeof timestamp !== "number" || !Number.isSafeInteger(timestamp) || !isFreshTimestamp(timestamp)) {
    return NextResponse.json({ error: "body, wallet, fresh timestamp, and signature are required" }, { status: 400 })
  }
  if (body.trim().length === 0 || body.length > 20_000) {
    return NextResponse.json({ error: "body must contain 1–20000 characters" }, { status: 400 })
  }
  if (!(await verifySignalSignature(wallet, { title: "", body, timestamp }, signature))) {
    return NextResponse.json({ error: "Invalid wallet signature" }, { status: 403 })
  }

  try {
    const document = await putSignalBody(getSignalSpikePool(), id, body, expectedVersion, wallet)
    return NextResponse.json({ document }, { headers: { ETag: etag(document.version) } })
  } catch (error) {
    if (error instanceof SignalDocumentConflictError) {
      return NextResponse.json(
        { error: "Version conflict", current_version: error.currentVersion },
        { status: 409, headers: { ETag: etag(error.currentVersion) } },
      )
    }
    if (error instanceof SignalDocumentNotFoundError) {
      return NextResponse.json({ error: "Signal not found" }, { status: 404 })
    }
    if (error instanceof SignalDocumentForbiddenError) {
      return NextResponse.json({ error: "Only the signal author may edit this document" }, { status: 403 })
    }
    return NextResponse.json({ error: "Signal update failed" }, { status: 500 })
  }
}