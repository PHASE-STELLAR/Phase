import { NextRequest } from "next/server"
import { StrKey } from "@stellar/stellar-sdk"
import {
  getSignal,
  createReply,
  parseVersionHeader,
  signalETag,
  VersionConflictError,
} from "@/lib/signal-store"
import { createNotification } from "@/lib/notification-store"
import { createApiRequestContext } from "@/lib/api-observability"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

type ReplyBody = {
  body?: unknown
  wallet?: unknown
  signature?: unknown
  parent_version?: unknown
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const api = createApiRequestContext(request, "/api/signals/[id]/replies")
  const { id } = await params
  let body: ReplyBody
  try {
    body = (await request.json()) as ReplyBody
  } catch {
    return api.json({ error: "Invalid JSON" }, { status: 400, event: "signals.reply.invalid_json" })
  }

  if (typeof body.wallet !== "string" || !StrKey.isValidEd25519PublicKey(body.wallet)) {
    return api.json(
      { error: "Invalid wallet address" },
      { status: 400, event: "signals.reply.validation_failed", metadata: { reason: "wallet" } },
    )
  }
  if (typeof body.signature !== "string" || body.signature.length === 0) {
    return api.json(
      { error: "Signature required" },
      { status: 400, event: "signals.reply.validation_failed", metadata: { reason: "signature" } },
    )
  }
  if (typeof body.body !== "string" || body.body.trim().length === 0) {
    return api.json(
      { error: "Body required" },
      { status: 400, event: "signals.reply.validation_failed", metadata: { reason: "body" } },
    )
  }
  if (body.body.trim().length > 500) {
    return api.json(
      { error: "Body max 500 chars" },
      { status: 400, event: "signals.reply.validation_failed", metadata: { reason: "body_length" } },
    )
  }

  // Required optimistic-concurrency precondition: a reply must declare which
  // version of the parent signal it was composed against. `parent_version` in
  // the body is canonical; an If-Match header is accepted as an equivalent
  // version carrier for HTTP clients.
  let parentVersion: number
  if (body.parent_version !== undefined) {
    const parsed = body.parent_version
    if (typeof parsed !== "number" || !Number.isInteger(parsed) || parsed < 1) {
      return api.json(
        { error: "Invalid parent_version", code: "VALIDATION_FAILED" },
        {
          status: 400,
          event: "signals.reply.validation_failed",
          metadata: { reason: "parent_version" },
        },
      )
    }
    parentVersion = parsed
  } else {
    const rawIfMatch = request.headers.get("if-match")
    if (rawIfMatch !== null && rawIfMatch.trim() !== "" && rawIfMatch.trim() !== "*") {
      const parsed = parseVersionHeader(rawIfMatch)
      if (parsed === null) {
        return api.json(
          { error: "Invalid If-Match", code: "VALIDATION_FAILED" },
          {
            status: 400,
            event: "signals.reply.validation_failed",
            metadata: { reason: "if_match" },
          },
        )
      }
      parentVersion = parsed
    } else {
      return api.json(
        {
          error: "parent_version is required (the signal version this reply was composed against)",
          code: "PARENT_VERSION_REQUIRED",
        },
        {
          status: 428,
          event: "signals.reply.parent_version_required",
          metadata: { signal_id: id },
        },
      )
    }
  }

  try {
    const signal = await getSignal(id)
    if (!signal) {
      return api.json(
        { error: "Signal not found" },
        { status: 404, event: "signals.reply.signal_missing", metadata: { signal_id: id } },
      )
    }

    const walletStr = body.wallet
    const res = await fetch(
      `${request.nextUrl.origin}/api/artist-profile?walletAddress=${encodeURIComponent(walletStr)}`,
      { headers: { "x-correlation-id": api.correlationId } },
    ).catch((error) => {
      api.log("warn", "signals.reply.profile_lookup_failed", { error })
      return null
    })
    let author_display = `${walletStr.slice(0, 4)}...${walletStr.slice(-4)}`
    if (res?.ok) {
      const data = (await res.json().catch(() => ({}))) as { alias?: string | null }
      if (typeof data.alias === "string" && data.alias.trim().length > 0) {
        author_display = data.alias.trim()
      }
    }

    const reply = await createReply(
      {
        signal_id: id,
        author_wallet: walletStr,
        author_display,
        body: (body.body as string).trim(),
        upvotes: [],
        signature: body.signature as string,
      },
      parentVersion,
    )

    if (signal.author_wallet !== walletStr) {
      void createNotification(signal.author_wallet, "signal_reply", {
        reply_author_wallet: walletStr,
        reply_author_name: author_display,
        signal_id: id,
        signal_title: signal.title,
      }).catch((error) => api.log("warn", "signals.reply.notification_failed", { error }))
    }

    return api.json(
      { reply, parent_version: parentVersion },
      {
        status: 201,
        event: "signals.reply.created",
        metadata: { signal_id: id, reply_id: reply.id, parent_version: parentVersion },
        headers: { ETag: signalETag(signal.version) },
      },
    )
  } catch (error) {
    if (error instanceof VersionConflictError) {
      return api.json(
        {
          error: "Version conflict",
          code: "VERSION_CONFLICT",
          current_version: error.currentVersion,
          currentVersion: error.currentVersion,
        },
        {
          status: 409,
          event: "signals.version_conflict",
          metadata: { signal_id: id, route: "replies", current_version: error.currentVersion },
          headers: { ETag: signalETag(error.currentVersion) },
        },
      )
    }
    return api.errorJson(error, 500, "signals.reply.create_failed")
  }
}
