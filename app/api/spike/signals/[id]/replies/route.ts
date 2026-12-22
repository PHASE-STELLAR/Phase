import { NextRequest, NextResponse } from "next/server"
import { verifySignalSignature } from "@/lib/viewer-signature"
import {
  appendSignalReply,
  getSignalSpikePool,
  SignalDocumentConflictError,
  SignalDocumentNotFoundError,
  SignalReplyReplayError,
} from "@/lib/postgres-signal-spike"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

function isFreshTimestamp(timestamp: number): boolean {
  return Math.abs(Date.now() - timestamp) <= 5 * 60 * 1000
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  if (process.env.NODE_ENV === "production" || process.env.SIGNAL_SPIKE_API_ENABLED !== "true") {
    return NextResponse.json({ error: "Signal spike API is disabled" }, { status: 404 })
  }
  const { id } = await params
  let payload: unknown
  try {
    payload = await request.json()
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 })
  }
  if (typeof payload !== "object" || payload === null) {
    return NextResponse.json({ error: "Invalid request" }, { status: 400 })
  }
  const { body, wallet, signature, timestamp, parent_version: parentVersion } = payload as {
    body?: unknown
    wallet?: unknown
    signature?: unknown
    timestamp?: unknown
    parent_version?: unknown
  }
  if (typeof body !== "string" || body.trim().length === 0 || body.length > 500) {
    return NextResponse.json({ error: "body must contain 1–500 characters" }, { status: 400 })
  }
  if (typeof parentVersion !== "number" || !Number.isSafeInteger(parentVersion) || parentVersion < 1) {
    return NextResponse.json({ error: "A valid parent_version is required" }, { status: 400 })
  }
  if (typeof wallet !== "string" || typeof signature !== "string" ||
      typeof timestamp !== "number" || !Number.isSafeInteger(timestamp) || !isFreshTimestamp(timestamp)) {
    return NextResponse.json({ error: "wallet, fresh timestamp, and signature are required" }, { status: 400 })
  }
  if (!(await verifySignalSignature(wallet, { title: "", body: body.trim(), timestamp }, signature))) {
    return NextResponse.json({ error: "Invalid wallet signature" }, { status: 403 })
  }

  try {
    const reply = await appendSignalReply(getSignalSpikePool(), id, wallet, body.trim(), parentVersion, signature)
    return NextResponse.json({ reply }, { status: 201 })
  } catch (error) {
    if (error instanceof SignalDocumentConflictError) {
      return NextResponse.json(
        { error: "Signal changed since this reply was composed", current_version: error.currentVersion },
        { status: 409 },
      )
    }
    if (error instanceof SignalDocumentNotFoundError) {
      return NextResponse.json({ error: "Signal not found" }, { status: 404 })
    }
    if (error instanceof SignalReplyReplayError) {
      return NextResponse.json({ error: "Signed reply already submitted" }, { status: 409 })
    }
    return NextResponse.json({ error: "Reply creation failed" }, { status: 500 })
  }
}