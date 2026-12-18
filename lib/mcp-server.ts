/**
 * Read-only MCP server — issue #618 (spike 686), phase-202.
 *
 * Machine-facing JSON-RPC surface over four read tools: collection state, phase
 * (drop window) status, the offer book and offer history. Every call needs a
 * SEP-10 bearer session (phase-162); there is no anonymous mode.
 *
 * Invariants:
 * - No write tool exists. `MCP_READONLY_TOOLS` is the whole registry and the
 *   handlers only SELECT; nothing here signs or submits a transaction.
 * - Inputs are validated by strict Zod schemas (unknown keys rejected).
 * - Failures carry a code from the closed MCP taxonomy
 *   (lib/phase-error-taxonomy.ts) and a deterministic HTTP status.
 * - Rate limits are per session (hash of the bearer token, never logged).
 * - Responses omit wallet addresses; counters carry no labels.
 *
 * Rollback: unset phase-202 — the route 404s. No persisted state (the limiter
 * is in-memory).
 */

import { createHash } from "node:crypto"
import { z } from "zod"
import { isFeatureEnabled } from "@/lib/feature-flags"
import { MCP_ERROR_CODES, TRANSPORT_ERROR_CODES, describeAnyPhaseError } from "@/lib/phase-error-taxonomy"
import { incSecurityCounter } from "@/lib/security-counters"
import { resolveSessionWallet } from "@/lib/sep10-auth"
import { getDb } from "@/lib/sqlite-db"

export function isMcpServerEnabled(): boolean {
  return isFeatureEnabled("phase-202")
}

export function mcp202RollbackNote(): string {
  return "Rollback phase-202: unset NEXT_PUBLIC_FEATURE_PHASE_202 / FEATURE_PHASE_202 or set 0/false and restart. The MCP route 404s; no persisted state."
}

export const MCP_RATE_LIMIT = { max: 30, windowMs: 60_000 } as const
const MAX_ROWS = 50

// ─── tool registry (read-only) ───────────────────────────────────────────────

const collectionId = z.number().int().positive()
const rowLimit = z.number().int().min(1).max(MAX_ROWS).optional()

const SCHEMAS = {
  phase_get_collection_state: z.object({ collection_id: collectionId }).strict(),
  phase_get_phase_status: z.object({ collection_id: collectionId }).strict(),
  phase_get_offer_book: z.object({ collection_id: collectionId, limit: rowLimit }).strict(),
  phase_get_history: z.object({ collection_id: collectionId, limit: rowLimit }).strict(),
} as const

export type McpToolName = keyof typeof SCHEMAS

const DESCRIPTIONS: Record<McpToolName, string> = {
  phase_get_collection_state: "Active listing count, floor price and pending offer count for a collection.",
  phase_get_phase_status: "Drop-window status (upcoming, live, ended or open) for a collection.",
  phase_get_offer_book: "Pending offers on a collection's active listings, highest first. Wallets are omitted.",
  phase_get_history: "Recently decided offers (accepted or rejected) for a collection. Wallets are omitted.",
}

export const MCP_READONLY_TOOLS: readonly McpToolName[] = Object.keys(SCHEMAS) as McpToolName[]

export function listMcpTools() {
  return MCP_READONLY_TOOLS.map((name) => ({
    name,
    description: DESCRIPTIONS[name],
    inputSchema: z.toJSONSchema(SCHEMAS[name]),
    annotations: { readOnlyHint: true },
  }))
}

type Row = Record<string, unknown>

function runTool(name: McpToolName, args: Record<string, unknown>, now: number): unknown {
  const db = getDb()
  switch (name) {
    case "phase_get_collection_state": {
      const { collection_id } = SCHEMAS[name].parse(args)
      const listings = db
        .prepare(
          "SELECT COUNT(*) AS active, MIN(price_phaselq) AS floor FROM listings WHERE collection_id = ? AND status = 'active'",
        )
        .get(collection_id) as Row
      const offers = db
        .prepare(
          `SELECT COUNT(*) AS pending FROM offers o JOIN listings l ON l.id = o.listing_id
           WHERE l.collection_id = ? AND o.status = 'pending' AND o.expires_at > ?`,
        )
        .get(collection_id, now) as Row
      return {
        collection_id,
        active_listings: Number(listings.active),
        floor_price_phaselq: listings.floor === null ? null : Number(listings.floor),
        pending_offers: Number(offers.pending),
      }
    }
    case "phase_get_phase_status": {
      const { collection_id } = SCHEMAS[name].parse(args)
      const w = db
        .prepare(
          "SELECT MIN(drop_start_at) AS starts, MAX(drop_end_at) AS ends FROM listings WHERE collection_id = ? AND status = 'active'",
        )
        .get(collection_id) as Row
      const starts = w.starts === null ? null : Number(w.starts)
      const ends = w.ends === null ? null : Number(w.ends)
      const status =
        starts === null && ends === null
          ? "open"
          : starts !== null && now < starts
            ? "upcoming"
            : ends !== null && now >= ends
              ? "ended"
              : "live"
      return { collection_id, status, drop_start_at: starts, drop_end_at: ends }
    }
    case "phase_get_offer_book": {
      const { collection_id, limit } = SCHEMAS[name].parse(args)
      const offers = db
        .prepare(
          `SELECT o.id, o.listing_id, l.token_id, o.amount_phaselq, o.created_at, o.expires_at
           FROM offers o JOIN listings l ON l.id = o.listing_id
           WHERE l.collection_id = ? AND o.status = 'pending' AND o.expires_at > ?
           ORDER BY o.amount_phaselq DESC, o.created_at ASC LIMIT ?`,
        )
        .all(collection_id, now, limit ?? 20)
      return { collection_id, offers, count: offers.length }
    }
    case "phase_get_history": {
      const { collection_id, limit } = SCHEMAS[name].parse(args)
      const events = db
        .prepare(
          `SELECT o.id, l.token_id, o.amount_phaselq, o.status, o.decided_at
           FROM offers o JOIN listings l ON l.id = o.listing_id
           WHERE l.collection_id = ? AND o.status IN ('accepted', 'rejected') AND o.decided_at IS NOT NULL
           ORDER BY o.decided_at DESC LIMIT ?`,
        )
        .all(collection_id, limit ?? 20)
      return { collection_id, events, count: events.length }
    }
  }
}

// ─── per-session rate limit ──────────────────────────────────────────────────

const windows = new Map<string, { start: number; count: number }>()

export function resetMcpRateLimitsForTests(): void {
  windows.clear()
}

function takeToken(sessionKey: string, now: number): { ok: true } | { ok: false; retryAfterSec: number } {
  for (const [k, w] of windows) if (now - w.start >= MCP_RATE_LIMIT.windowMs) windows.delete(k)
  const w = windows.get(sessionKey)
  if (!w) {
    windows.set(sessionKey, { start: now, count: 1 })
    return { ok: true }
  }
  if (w.count >= MCP_RATE_LIMIT.max) {
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil((w.start + MCP_RATE_LIMIT.windowMs - now) / 1000)) }
  }
  w.count += 1
  return { ok: true }
}

// ─── JSON-RPC handler ────────────────────────────────────────────────────────

export type McpHttpResult = {
  status: number
  headers?: Record<string, string>
  body: unknown
}

function failure(
  id: unknown,
  status: number,
  phaseCode: number,
  message: string,
  extra?: Record<string, unknown>,
  headers?: Record<string, string>,
): McpHttpResult {
  const d = describeAnyPhaseError(phaseCode)
  return {
    status,
    headers,
    body: {
      jsonrpc: "2.0",
      id: id ?? null,
      error: {
        code: -32000,
        message,
        data: { phase_code: phaseCode, discriminant: d?.discriminant, retryable: d?.retryable ?? false, ...extra },
      },
    },
  }
}

const requestSchema = z.object({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
})

export async function handleMcpRequest(request: Request, now: number = Date.now()): Promise<McpHttpResult> {
  const wallet = await resolveSessionWallet(request)
  if (!wallet) {
    incSecurityCounter("mcp_ro_unauthenticated")
    return failure(null, 401, MCP_ERROR_CODES.UNAUTHENTICATED, "SEP-10 bearer session required", undefined, {
      "WWW-Authenticate": "Bearer",
    })
  }

  const token = request.headers.get("authorization")!.slice("bearer ".length).trim()
  const gate = takeToken(createHash("sha256").update(token).digest("base64url"), now)
  if (!gate.ok) {
    incSecurityCounter("mcp_ro_rate_limited")
    return failure(null, 429, TRANSPORT_ERROR_CODES.RATE_LIMITED, "per-session rate limit exceeded", undefined, {
      "Retry-After": String(gate.retryAfterSec),
    })
  }

  let json: unknown
  try {
    json = await request.json()
  } catch {
    incSecurityCounter("mcp_ro_invalid_input")
    return failure(null, 400, MCP_ERROR_CODES.INVALID_INPUT, "request body is not valid JSON")
  }
  const parsed = requestSchema.safeParse(json)
  if (!parsed.success) {
    incSecurityCounter("mcp_ro_invalid_input")
    return failure(null, 400, MCP_ERROR_CODES.INVALID_INPUT, "malformed JSON-RPC request")
  }
  const { id, method, params } = parsed.data

  if (method === "tools/list") {
    return { status: 200, body: { jsonrpc: "2.0", id: id ?? null, result: { tools: listMcpTools() } } }
  }
  if (method !== "tools/call") {
    incSecurityCounter("mcp_ro_unknown_tool")
    return failure(id, 404, MCP_ERROR_CODES.UNKNOWN_TOOL, "unknown method")
  }

  const name = typeof params?.name === "string" ? params.name : ""
  if (!(MCP_READONLY_TOOLS as readonly string[]).includes(name)) {
    incSecurityCounter("mcp_ro_unknown_tool")
    return failure(id, 404, MCP_ERROR_CODES.UNKNOWN_TOOL, "unknown tool")
  }
  const toolName = name as McpToolName
  const args = params?.arguments ?? {}
  const checked = SCHEMAS[toolName].safeParse(args)
  if (!checked.success) {
    incSecurityCounter("mcp_ro_invalid_input")
    return failure(id, 400, MCP_ERROR_CODES.INVALID_INPUT, "invalid tool arguments", {
      issues: checked.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
    })
  }

  try {
    const result = runTool(toolName, checked.data, now)
    incSecurityCounter("mcp_ro_calls_ok")
    return {
      status: 200,
      body: { jsonrpc: "2.0", id: id ?? null, result: { content: [{ type: "text", text: JSON.stringify(result) }] } },
    }
  } catch {
    return failure(id, 500, MCP_ERROR_CODES.INTERNAL, "tool execution failed")
  }
}
