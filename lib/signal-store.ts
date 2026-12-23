import { nanoid } from "nanoid";
import { isFeatureEnabled } from "@/lib/feature-flags";
import { getDb } from "@/lib/sqlite-db";
import { applySyncCas, getPrimaryCasGate, shadowCasWrite } from "@/lib/async-cas";
import { recordSignalVersionConflict } from "@/lib/signal-version-metrics";
import { getLatestForTarget, hiddenTargetFilterSql, isModerationTriageEnabled } from "@/lib/moderation-triage";
import type { DatabaseSync } from "node:sqlite";

export type MediaAttachment = {
  ipfs_cid: string;
  ipfs_url: string;
  media_type: "image" | "video" | "audio";
  thumbnail_cid?: string;
  thumbnail_url?: string;
  file_size?: number;
  width?: number;
  height?: number;
};

export type SignalPollOption = {
  id: string;
  text: string;
  voters: string[];
};

export type SignalPoll = {
  options: SignalPollOption[];
  closes_at?: number;
};

export type Signal = {
  id: string;
  version: number;
  author_wallet: string;
  author_display: string;
  channel: "general" | "showcase" | string;
  title: string;
  body: string;
  nft_token_id?: number;
  nft_collection_id?: number;
  nft_name?: string;
  nft_image?: string;
  upvotes: string[];
  created_at: number;
  signature: string;
  signature_verified?: boolean;
  type?: "post" | "poll";
  poll?: SignalPoll;
  scheduled_for?: number;
  status?: "scheduled" | "published" | "cancelled";
  taken_down?: boolean;
  takedown_reason?: string;
  taken_down_at?: number;
  media?: MediaAttachment[];
};

export type SignalReply = {
  id: string;
  signal_id: string;
  author_wallet: string;
  author_display: string;
  body: string;
  upvotes: string[];
  created_at: number;
  signature: string;
  signature_verified?: boolean;
  media?: MediaAttachment[];
};

// SQLite is the only store for signals, replies, edit history, reactions and
// polls (indexed on channel+created_at, status, author_wallet, and signal_id).
// There is no JSON-file path. Every read-modify-write is guarded by the row
// `version` column, or by a BEGIN IMMEDIATE transaction where several rows
// must change together.

/**
 * Thrown when a caller's expected_version is behind the stored version. Every
 * mutating entry point that takes an expected version reports a mismatch this
 * way so the API can answer 409 instead of silently discarding the caller's
 * write.
 */
export class VersionConflictError extends Error {
  readonly currentVersion: number

  constructor(currentVersion: number) {
    super("Signal version conflict");
    this.name = "VersionConflictError";
    this.currentVersion = currentVersion;
  }
}

export function signalETag(version: number): string {
  return `"${version}"`;
}

/** Parses an If-Match / ETag value. Returns null when present but malformed. */
export function parseVersionHeader(raw: string): number | null {
  const trimmed = raw.trim();
  const unquoted =
    trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
      ? trimmed.slice(1, -1)
      : trimmed;
  const parsed = Number(unquoted);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : null;
}

type SignalRow = {
  id: string;
  version: number;
  author_wallet: string;
  author_display: string;
  channel: string;
  title: string;
  body: string;
  nft_token_id: number | null;
  nft_collection_id: number | null;
  nft_name: string | null;
  nft_image: string | null;
  upvotes_json: string;
  created_at: number;
  signature: string;
  signature_verified: number | null;
  type: string | null;
  poll_json: string | null;
  scheduled_for: number | null;
  status: string | null;
  taken_down: number;
  takedown_reason: string | null;
  taken_down_at: number | null;
  media_json: string | null;
};

type ReplyRow = {
  id: string;
  signal_id: string;
  author_wallet: string;
  author_display: string;
  body: string;
  upvotes_json: string;
  created_at: number;
  signature: string;
  signature_verified: number | null;
  media_json: string | null;
};

function rowToSignal(row: SignalRow): Signal {
  return {
    id: row.id,
    version: row.version,
    author_wallet: row.author_wallet,
    author_display: row.author_display,
    channel: row.channel,
    title: row.title,
    body: row.body,
    nft_token_id: row.nft_token_id ?? undefined,
    nft_collection_id: row.nft_collection_id ?? undefined,
    nft_name: row.nft_name ?? undefined,
    nft_image: row.nft_image ?? undefined,
    upvotes: JSON.parse(row.upvotes_json) as string[],
    created_at: row.created_at,
    signature: row.signature,
    signature_verified: row.signature_verified === 1,
    type: (row.type as Signal["type"]) ?? undefined,
    poll: row.poll_json
      ? (JSON.parse(row.poll_json) as SignalPoll)
      : undefined,
    scheduled_for: row.scheduled_for ?? undefined,
    status: (row.status as Signal["status"]) ?? undefined,
    taken_down: row.taken_down === 1 ? true : undefined,
    takedown_reason: row.takedown_reason ?? undefined,
    taken_down_at: row.taken_down_at ?? undefined,
    media: row.media_json
      ? (JSON.parse(row.media_json) as MediaAttachment[])
      : undefined,
  };
}

function rowToReply(row: ReplyRow): SignalReply {
  return {
    id: row.id,
    signal_id: row.signal_id,
    author_wallet: row.author_wallet,
    author_display: row.author_display,
    body: row.body,
    upvotes: JSON.parse(row.upvotes_json) as string[],
    created_at: row.created_at,
    signature: row.signature,
    signature_verified: row.signature_verified === 1,
    media: row.media_json
      ? (JSON.parse(row.media_json) as MediaAttachment[])
      : undefined,
  };
}

function getSignalRow(id: string): SignalRow | undefined {
  return getDb().prepare("SELECT * FROM signals WHERE id = ?").get(id) as
    | SignalRow
    | undefined;
}

/** hot = upvotes + recency weighted (upvotes * 3 + created_at/1000) */
function hotScore(s: Signal): number {
  return s.upvotes.length * 3 + s.created_at / 1000;
}

export async function getSignals(
  channel?: string,
  sort: "hot" | "new" | "top" = "hot",
): Promise<Signal[]> {
  const now = Date.now();
  const conditions: string[] = [
    "status != 'cancelled'",
    "(scheduled_for IS NULL OR scheduled_for <= ?)",
  ];
  const params: Array<string | number> = [now];

  if (isModerationEnabled()) {
    conditions.push("taken_down = 0");
  }
  // phase-146: an AI hold hides the signal from every listing until a human
  // resolves it. The row itself is untouched, so rollback restores the list.
  if (isModerationTriageEnabled()) {
    conditions.push(hiddenTargetFilterSql("signal", "signals.id"));
  }
  if (channel && channel !== "all") {
    conditions.push("channel = ?");
    params.push(channel);
  }

  const rows = getDb()
    .prepare(`SELECT * FROM signals WHERE ${conditions.join(" AND ")}`)
    .all(...params) as SignalRow[];

  let items = rows.map(rowToSignal);
  if (sort === "new") {
    items.sort((a, b) => b.created_at - a.created_at);
  } else if (sort === "top") {
    items.sort((a, b) => b.upvotes.length - a.upvotes.length);
  } else {
    items.sort((a, b) => hotScore(b) - hotScore(a));
  }
  return items;
}

export async function getSignal(id: string): Promise<Signal | null> {
  const row = getSignalRow(id);
  return row ? rowToSignal(row) : null;
}

export async function createSignal(
  data: Omit<Signal, "id" | "created_at" | "version">,
): Promise<Signal> {
  const now = Date.now();
  const scheduled =
    isFeatureEnabled("phase-89") &&
    data.scheduled_for != null &&
    data.scheduled_for > now;
  const signal: Signal = {
    ...data,
    id: nanoid(10),
    version: 1,
    created_at: now,
    ...(scheduled
      ? { status: "scheduled" as const }
      : { status: "published" as const }),
  };

  getDb()
    .prepare(
      `INSERT INTO signals
         (id, author_wallet, author_display, channel, title, body,
          nft_token_id, nft_collection_id, nft_name, nft_image,
          upvotes_json, upvote_count, created_at, signature,
          signature_verified, type,
          poll_json, scheduled_for, status, taken_down, takedown_reason,
          taken_down_at, media_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      signal.id,
      signal.author_wallet,
      signal.author_display,
      signal.channel,
      signal.title,
      signal.body,
      signal.nft_token_id ?? null,
      signal.nft_collection_id ?? null,
      signal.nft_name ?? null,
      signal.nft_image ?? null,
      JSON.stringify(signal.upvotes ?? []),
      (signal.upvotes ?? []).length,
      signal.created_at,
      signal.signature,
      signal.signature_verified ? 1 : 0,
      signal.type ?? null,
      signal.poll ? JSON.stringify(signal.poll) : null,
      signal.scheduled_for ?? null,
      signal.status ?? null,
      signal.taken_down ? 1 : 0,
      signal.takedown_reason ?? null,
      signal.taken_down_at ?? null,
      signal.media ? JSON.stringify(signal.media) : null,
    );

  return signal;
}

export async function getScheduledSignals(wallet: string): Promise<Signal[]> {
  if (!isFeatureEnabled("phase-89")) return [];
  const now = Date.now();
  const rows = getDb()
    .prepare(
      `SELECT * FROM signals
       WHERE author_wallet = ? AND status = 'scheduled' AND scheduled_for > ?
       ORDER BY scheduled_for ASC`,
    )
    .all(wallet, now) as SignalRow[];
  return rows.map(rowToSignal);
}

export async function cancelScheduledSignal(
  id: string,
  wallet: string,
): Promise<Signal> {
  const row = getSignalRow(id);
  if (!row) throw new Error("Signal not found");
  if (row.author_wallet !== wallet) throw new Error("Not signal owner");
  if (row.status !== "scheduled") throw new Error("Signal is not scheduled");
  if ((row.scheduled_for ?? 0) <= Date.now())
    throw new Error("Signal has already published");
  getDb()
    .prepare("UPDATE signals SET status = 'cancelled' WHERE id = ?")
    .run(id);
  return rowToSignal({ ...row, status: "cancelled" });
}

/**
 * Cast (or move) a wallet's poll vote, guarded by the `version` column.
 *
 * `poll_json` is a JSON blob, so voting is a read-modify-write. Without a
 * guard, two instances that read the same row would each write back their own
 * copy and one vote would vanish. Same pattern as `upvoteSignal`: the UPDATE
 * is `WHERE id = ? AND version = ?`, and a lost race re-reads and recomputes.
 */
export async function voteOnPoll(
  signalId: string,
  optionId: string,
  wallet: string,
): Promise<Signal> {
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    const row = getSignalRow(signalId);
    if (!row || row.type !== "poll" || !row.poll_json)
      throw new Error("Poll not found");
    const poll = JSON.parse(row.poll_json) as SignalPoll;
    if (poll.closes_at && poll.closes_at <= Date.now())
      throw new Error("Poll is closed");
    const selected = poll.options.find((option) => option.id === optionId);
    if (!selected) throw new Error("Poll option not found");
    for (const option of poll.options) {
      option.voters = option.voters.filter((voter) => voter !== wallet);
    }
    selected.voters.push(wallet);

    const pollJson = JSON.stringify(poll);
    const nextVersion = row.version + 1;
    const update = {
      table: "signals",
      sql: `UPDATE signals
              SET poll_json = ?, version = ?
            WHERE id = ? AND version = ?`,
      params: [pollJson, nextVersion, signalId, row.version],
    };
    const applied = applySyncCas(getPrimaryCasGate(), update);
    if (applied) {
      shadowCasWrite(update);
      return rowToSignal({ ...row, poll_json: pollJson, version: nextVersion });
    }
    // Lost the CAS: a peer committed between our read and our write.
    recordSignalVersionConflict("vote", { retried: true });
  }

  const current = getSignalRow(signalId);
  throw new VersionConflictError(current ? current.version : 0);
}

/**
 * Bounded retries for the optimistic-concurrency loop below. A lost CAS means
 * another writer committed between our read and our write; because the guard
 * is version-based (not wall-clock), retries converge. 8 covers 50 concurrent
 * writers with room to spare.
 */
const MAX_CAS_ATTEMPTS = 8;

/**
 * Toggle a wallet's upvote, guarded by the `version` column.
 *
 * `upvotes_json` is a JSON blob, so toggling is a read-modify-write. Two
 * writers that both read the same row would otherwise both write back their
 * own copy of the array and one upvote would vanish. The UPDATE is therefore
 * guarded with `WHERE id = ? AND version = ?`: if another process committed in
 * between, `changes` comes back 0 and we re-read and retry.
 *
 * Passing `expectedVersion` additionally makes this a client-driven
 * compare-and-swap — a caller that composed its action against a stale view
 * gets a VersionConflictError instead of clobbering the newer state.
 */
export async function upvoteSignal(
  id: string,
  wallet: string,
  expectedVersion?: number,
): Promise<Signal> {
  for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
    const row = getSignalRow(id);
    if (!row) throw new Error("Signal not found");
    if (expectedVersion !== undefined && row.version !== expectedVersion) {
      recordSignalVersionConflict("upvote");
      throw new VersionConflictError(row.version);
    }

    const upvotes = JSON.parse(row.upvotes_json) as string[];
    const idx = upvotes.indexOf(wallet);
    if (idx === -1) {
      upvotes.push(wallet);
    } else {
      upvotes.splice(idx, 1);
    }
    const upvotesJson = JSON.stringify(upvotes);
    const nextVersion = row.version + 1;

    const update = {
      table: "signals",
      sql: `UPDATE signals
              SET upvotes_json = ?, upvote_count = ?, version = ?
            WHERE id = ? AND version = ?`,
      params: [upvotesJson, upvotes.length, nextVersion, id, row.version],
    };
    const applied = applySyncCas(getPrimaryCasGate(), update);
    if (applied) {
      shadowCasWrite(update);
      return rowToSignal({ ...row, upvotes_json: upvotesJson, version: nextVersion });
    }
    // Lost the CAS: a peer committed between our read and our write, so the
    // next iteration recomputes against their result.
    recordSignalVersionConflict("upvote", { retried: true });
  }

  // Every attempt lost the race. Surface the current state so the caller can
  // retry against a fresh version rather than overwriting blindly.
  const current = getSignalRow(id);
  throw new VersionConflictError(current ? current.version : 0);
}

export async function getReplies(signal_id: string): Promise<SignalReply[]> {
  const hidden = isModerationTriageEnabled()
    ? ` AND ${hiddenTargetFilterSql("reply", "signal_replies.id")}`
    : "";
  const rows = getDb()
    .prepare(
      `SELECT * FROM signal_replies WHERE signal_id = ?${hidden} ORDER BY created_at ASC`,
    )
    .all(signal_id) as ReplyRow[];
  return rows.map(rowToReply);
}

export type SignalModerationHold = { queue_id: string; appealable: boolean };

/**
 * phase-146: the display view of a signal. A held signal keeps its id, author
 * and version (so its author can find it and appeal) but loses every field that
 * carries the held content. Use this wherever a signal is rendered; editing
 * paths keep reading the raw row.
 */
export function withModerationView(
  signal: Signal,
): Signal & { moderation_hold?: SignalModerationHold } {
  if (!isModerationTriageEnabled()) return signal;
  const latest = getLatestForTarget("signal", signal.id);
  if (!latest || latest.visibility !== "hidden") return signal;
  return {
    ...signal,
    title: "",
    body: "",
    nft_image: undefined,
    media: undefined,
    poll: undefined,
    moderation_hold: { queue_id: latest.id, appealable: latest.appealed_at === null },
  };
}

/**
 * Append a reply. When `expectedParentVersion` is given the append is refused
 * unless the parent signal is still at that version.
 *
 * The check runs inside the same `BEGIN IMMEDIATE` as the INSERT so the
 * version cannot change between the test and the write. Callers that already
 * compared the version before calling (the API does, to produce a 409 with the
 * live version) pass it through so that pre-check stays advisory and this one
 * is authoritative.
 */
export async function createReply(
  data: Omit<SignalReply, "id" | "created_at">,
  expectedParentVersion?: number,
): Promise<SignalReply> {
  const db = getDb();
  const reply: SignalReply = {
    ...data,
    id: nanoid(10),
    created_at: Date.now(),
  };

  if (expectedParentVersion === undefined) {
    db.prepare(
      `INSERT INTO signal_replies
         (id, signal_id, author_wallet, author_display, body,
          upvotes_json, created_at, signature, signature_verified, media_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      reply.id,
      reply.signal_id,
      reply.author_wallet,
      reply.author_display,
      reply.body,
      JSON.stringify(reply.upvotes ?? []),
      reply.created_at,
      reply.signature,
      reply.signature_verified ? 1 : 0,
      reply.media ? JSON.stringify(reply.media) : null,
    );
    return reply;
  }

  db.exec("BEGIN IMMEDIATE");
  try {
    const parent = getSignalRow(reply.signal_id);
    if (!parent) throw new Error("Signal not found");
    if (parent.version !== expectedParentVersion) {
      recordSignalVersionConflict("reply");
      throw new VersionConflictError(parent.version);
    }
    db.prepare(
      `INSERT INTO signal_replies
         (id, signal_id, author_wallet, author_display, body,
          upvotes_json, created_at, signature, signature_verified, media_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      reply.id,
      reply.signal_id,
      reply.author_wallet,
      reply.author_display,
      reply.body,
      JSON.stringify(reply.upvotes ?? []),
      reply.created_at,
      reply.signature,
      reply.signature_verified ? 1 : 0,
      reply.media ? JSON.stringify(reply.media) : null,
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return reply;
}

export async function getSignalChannelStats(
  worldNames: Record<string, string>,
): Promise<Array<{ id: string; label: string; count: number }>> {
  const db = getDb();
  const countRows = db
    .prepare("SELECT channel, COUNT(*) as n FROM signals GROUP BY channel")
    .all() as Array<{ channel: string; n: number }>;
  const counts: Record<string, number> = {};
  let total = 0;
  for (const { channel, n } of countRows) {
    counts[channel] = n;
    total += n;
  }

  const channels: Array<{ id: string; label: string; count: number }> = [
    { id: "all", label: "All signals", count: total },
    { id: "showcase", label: "NFT showcase", count: counts["showcase"] ?? 0 },
    { id: "general", label: "General", count: counts["general"] ?? 0 },
  ];
  for (const [id, label] of Object.entries(worldNames)) {
    channels.push({ id, label, count: counts[id] ?? 0 });
  }
  return channels;
}

// ─── phase-113: narrative content moderation with takedown flow ────────────
// Isolated, flag-gated. Abusive lore/signals previously had no removal path.
// When enabled, taken-down signals are excluded from getSignals() listings.
// When flag off, takedown/restore are no-ops on the read path (zero regression).
// Rollback: unset NEXT_PUBLIC_FEATURE_PHASE_113 / FEATURE_PHASE_113.

export function isModerationEnabled(): boolean {
  const v = (
    process.env.NEXT_PUBLIC_FEATURE_PHASE_113 ??
    process.env.FEATURE_PHASE_113 ??
    ""
  )
    .trim()
    .toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

/** Marks a signal as taken down. Hidden from getSignals() listings while phase-113 is enabled. */
export async function takedownSignal(
  id: string,
  reason: string,
): Promise<Signal> {
  const row = getSignalRow(id);
  if (!row) throw new Error("Signal not found");
  const { assertNoLegalHold } = await import("@/lib/legal-hold");
  await assertNoLegalHold("signal", id, "takedown", row.author_wallet);
  const taken_down_at = Date.now();
  getDb()
    .prepare(
      "UPDATE signals SET taken_down = 1, takedown_reason = ?, taken_down_at = ? WHERE id = ?",
    )
    .run(reason, taken_down_at, id);
  return rowToSignal({
    ...row,
    taken_down: 1,
    takedown_reason: reason,
    taken_down_at,
  });
}

/** Reinstates a previously taken-down signal (rollback path). */
export async function restoreSignal(id: string): Promise<Signal> {
  const row = getSignalRow(id);
  if (!row) throw new Error("Signal not found");
  const { assertNoLegalHold } = await import("@/lib/legal-hold");
  await assertNoLegalHold("signal", id, "restore", row.author_wallet);
  getDb()
    .prepare(
      "UPDATE signals SET taken_down = 0, takedown_reason = NULL, taken_down_at = NULL WHERE id = ?",
    )
    .run(id);
  return rowToSignal({
    ...row,
    taken_down: 0,
    takedown_reason: null,
    taken_down_at: null,
  });
}

// ─── phase-116: narrative contributor attribution & credit ledger ───────────
// Isolated, flag-gated. Co-authors now receive on-chain credit via a
// side-car ledger. When flag off, helpers return empty / no-op (zero regression).
// Rollback: unset NEXT_PUBLIC_FEATURE_PHASE_116 / FEATURE_PHASE_116.

export {
  isPhase116Enabled,
  flag116RollbackNote,
  getSignalContributors,
  addSignalContributor,
  removeSignalContributor,
  computeCreditLedger,
  getGlobalCreditStats,
  clearContributorMemoryForTests,
  seedContributorForSignal,
  ContributorRoleSchema,
  ContributorEntrySchema,
  CreditLedgerEntrySchema,
  SignalContributorsSchema,
  AddContributorRequestSchema,
} from "@/lib/contributor-ledger";
export type {
  ContributorEntry,
  CreditLedgerEntry,
  SignalContributors,
  ContributorRole,
  AddContributorRequest,
} from "@/lib/contributor-ledger";

// ─── phase-156 (Module #56): faucet / participation deny-list with governance veto ───
// Isolated, flag-gated. Abusive wallets previously could not be cleanly excluded.
// When enabled, the replies route rejects posts from denied wallets. When flag
// off, isWalletDenied() returns false (zero regression).
// Rollback: unset NEXT_PUBLIC_FEATURE_PHASE_156 / FEATURE_PHASE_156.
export {
  isFaucetDenyListEnabled,
  flag156RollbackNote,
  proposeDenyListEntry,
  castGovernanceVeto,
  liftDenyListEntry,
  isWalletDenied,
  getWalletDenyEntry,
  listDenyList,
  getDenyListEntry,
  deriveDenyStatus,
  governanceSigners,
  isGovernanceSigner,
  clearDenyListForTests,
  FaucetDenyListError,
  AddDenyRequestSchema,
  GovernanceVetoSchema,
  DEFAULT_VETO_QUORUM,
} from "@/lib/faucet-deny-list";
export type {
  DenyListEntry,
  DenyListStatus,
  AddDenyRequest,
  GovernanceVeto,
} from "@/lib/faucet-deny-list";

import { z } from "zod";

export const AttributionInReplySchema = z.object({
  contributors: z
    .array(
      z.object({
        wallet: z
          .string()
          .trim()
          .length(56)
          .regex(/^G[A-Z2-7]{55}$/),
        displayName: z.string().trim().min(1).max(48),
        role: z
          .enum(["author", "co_author", "editor", "illustrator", "translator"])
          .default("co_author"),
        shareBps: z.number().int().min(0).max(10_000).default(1000),
      }),
    )
    .max(5)
    .optional(),
});

export type AttributionInReply = z.infer<typeof AttributionInReplySchema>;

/**
 * Records reply co-authors into the contributor ledger (flag-gated).
 * Best-effort; failures are logged but do not block reply creation.
 */
export async function recordReplyAttribution(
  signalId: string,
  replyAuthorWallet: string,
  attribution: AttributionInReply | null,
): Promise<void> {
  const flagOn = (() => {
    try {
      const v = (
        process.env.NEXT_PUBLIC_FEATURE_PHASE_116 ??
        process.env.FEATURE_PHASE_116 ??
        ""
      )
        .trim()
        .toLowerCase();
      return v === "1" || v === "true" || v === "yes" || v === "on";
    } catch {
      return false;
    }
  })();
  if (!flagOn) return;
  if (!attribution?.contributors || attribution.contributors.length === 0)
    return;
  try {
    const { addSignalContributor } = await import("@/lib/contributor-ledger");
    for (const c of attribution.contributors) {
      try {
        await addSignalContributor(signalId, {
          wallet: c.wallet,
          displayName: c.displayName,
          role: c.role,
          shareBps: c.shareBps,
          addedBy: replyAuthorWallet,
          signature: null,
        });
      } catch {
        // per-contributor errors non-blocking
      }
    }
  } catch {
    // ledger unavailable
  }
}

// ── Issue #104: IPFS Media Attachments (phase-86) ─────────────────────────────

export function isPhase86Enabled(): boolean {
  const v = (
    process.env.NEXT_PUBLIC_FEATURE_PHASE_86 ??
    process.env.FEATURE_PHASE_86 ??
    ""
  )
    .trim()
    .toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

export async function addMediaToSignal(
  signalId: string,
  media: MediaAttachment,
): Promise<Signal> {
  if (!isPhase86Enabled()) throw new Error("phase-86 disabled");
  const row = getSignalRow(signalId);
  if (!row) throw new Error("Signal not found");

  const mediaList: MediaAttachment[] = row.media_json
    ? (JSON.parse(row.media_json) as MediaAttachment[])
    : [];
  mediaList.push(media);
  const mediaJson = JSON.stringify(mediaList);

  getDb()
    .prepare("UPDATE signals SET media_json = ? WHERE id = ?")
    .run(mediaJson, signalId);
  return rowToSignal({ ...row, media_json: mediaJson });
}

export async function addMediaToReply(
  replyId: string,
  media: MediaAttachment,
): Promise<SignalReply> {
  if (!isPhase86Enabled()) throw new Error("phase-86 disabled");
  const db = getDb();
  const row = db
    .prepare("SELECT * FROM signal_replies WHERE id = ?")
    .get(replyId) as ReplyRow | undefined;
  if (!row) throw new Error("Reply not found");

  const mediaList: MediaAttachment[] = row.media_json
    ? (JSON.parse(row.media_json) as MediaAttachment[])
    : [];
  mediaList.push(media);
  const mediaJson = JSON.stringify(mediaList);

  db.prepare("UPDATE signal_replies SET media_json = ? WHERE id = ?").run(
    mediaJson,
    replyId,
  );
  return rowToReply({ ...row, media_json: mediaJson });
}

export async function generateThumbnail(
  ipfsCid: string,
  maxWidth: number = 400,
): Promise<{ cid: string; url: string } | null> {
  if (!isPhase86Enabled()) return null;
  // Placeholder implementation - would use image processing library
  // For now, return the original as thumbnail
  return {
    cid: ipfsCid,
    url: `https://gateway.pinata.cloud/ipfs/${ipfsCid}`,
  };
}

// ── Issue #64 (phase-136): per-CID IPFS gateway resolution cache ──────────────
//
// Isolated, flag-gated. Every metadata read re-resolved a CID against the
// gateway list from scratch, so repeated reads of the same attachment paid the
// gateway-selection cost again and again, and a degrading gateway kept being
// picked until it hard-failed. This module memoizes the resolution per CID
// (TTL) and keeps a rolling health score per gateway (success ratio + EWMA
// latency) so the best gateway wins and a cache entry pinned to a failing
// gateway is dropped on the next recorded failure.
//
// Feature flag: phase-136 (NEXT_PUBLIC_FEATURE_PHASE_136 / FEATURE_PHASE_136)
// Rollback: unset the flag → resolveCidGateway() falls back to a deterministic
//           first-gateway pick with no caching. No persistent state to revert.

export function isPhase136Enabled(): boolean {
  return isFeatureEnabled("phase-136");
}

export function flag136RollbackNote(): string {
  return "Rollback phase-136: unset NEXT_PUBLIC_FEATURE_PHASE_136 / FEATURE_PHASE_136 or set to 0/false and restart. CID resolution falls back to a first-gateway pick with no cache; no data migration to undo.";
}

export const CID_RESOLUTION_GATEWAYS = [
  "https://w3s.link/ipfs",
  "https://dweb.link/ipfs",
  "https://ipfs.io/ipfs",
  "https://cloudflare-ipfs.com/ipfs",
] as const;

const CID_RESOLUTION_DEFAULT_TTL_MS = 5 * 60 * 1000;
const CID_RESOLUTION_MAX_ENTRIES = 256;
const GATEWAY_LATENCY_EWMA_ALPHA = 0.3;

export const CidResolutionRequestSchema = z.object({
  cid: z
    .string()
    .trim()
    .min(4)
    .max(512)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/, "Invalid CID or CID path"),
  ttlMs: z
    .number()
    .int()
    .min(1_000)
    .max(24 * 60 * 60 * 1000)
    .optional(),
});

export type CidResolutionRequest = z.infer<typeof CidResolutionRequestSchema>;

export const GatewayOutcomeSchema = z.object({
  gateway: z.string().trim().url(),
  ok: z.boolean(),
  latencyMs: z.number().min(0).max(120_000).default(0),
});

export type GatewayOutcome = z.infer<typeof GatewayOutcomeSchema>;

export type CidGatewayResolution = {
  cid: string;
  url: string;
  gateway: string;
  score: number;
  fromCache: boolean;
  resolvedAt: number;
  expiresAt: number;
};

export class CidResolutionError extends Error {
  code: "FLAG_DISABLED" | "VALIDATION_FAILED" | "NO_GATEWAY";
  details?: unknown;
  constructor(
    code: CidResolutionError["code"],
    message: string,
    details?: unknown,
  ) {
    super(message);
    this.name = "CidResolutionError";
    this.code = code;
    this.details = details;
  }
}

type GatewayHealth = { ok: number; fail: number; ewmaLatencyMs: number };
type CidResolutionEntry = {
  gateway: string;
  url: string;
  resolvedAt: number;
  expiresAt: number;
};

const cidResolutionCache = new Map<string, CidResolutionEntry>();
const gatewayHealth = new Map<string, GatewayHealth>();

function normalizeGatewayBase(gateway: string): string {
  return gateway.trim().replace(/\/+$/, "");
}

function normalizeCidPath(cid: string): string {
  return cid.trim().replace(/^ipfs:\/\//i, "").replace(/^\/+/, "");
}

/**
 * Pulls the `<cid>/<path?>` portion out of an `ipfs://…` URI or a
 * `https://gateway/ipfs/…` URL. Returns null for a non-IPFS value so callers can
 * skip resolution and keep the stored URL untouched.
 */
export function extractIpfsCidPath(value: string | undefined | null): string | null {
  if (!value) return null;
  const ipfsUri = value.match(/^ipfs:\/\/([A-Za-z0-9][A-Za-z0-9._/-]*)$/i);
  if (ipfsUri) return ipfsUri[1]!;
  const gatewayUrl = value.match(/\/ipfs\/([A-Za-z0-9][A-Za-z0-9._/-]*)$/i);
  if (gatewayUrl) return gatewayUrl[1]!;
  return null;
}

/** 0–100 health score: 70% success ratio, 30% latency (0ms→100, ≥5s→0). */
export function scoreGateway(gateway: string): number {
  const h = gatewayHealth.get(normalizeGatewayBase(gateway));
  if (!h || h.ok + h.fail === 0) return 50;
  const successRatio = h.ok / (h.ok + h.fail);
  const latencyScore = Math.max(0, 100 - (h.ewmaLatencyMs / 5_000) * 100);
  return Math.round(successRatio * 100 * 0.7 + latencyScore * 0.3);
}

function bestGateway(): { gateway: string; score: number } {
  let best = normalizeGatewayBase(CID_RESOLUTION_GATEWAYS[0]);
  let bestScore = -1;
  for (const raw of CID_RESOLUTION_GATEWAYS) {
    const gateway = normalizeGatewayBase(raw);
    const score = scoreGateway(gateway);
    if (score > bestScore) {
      best = gateway;
      bestScore = score;
    }
  }
  return { gateway: best, score: bestScore < 0 ? 50 : bestScore };
}

function evictCidResolutionIfNeeded(): void {
  if (cidResolutionCache.size <= CID_RESOLUTION_MAX_ENTRIES) return;
  const oldest = cidResolutionCache.keys().next().value as string | undefined;
  if (oldest) cidResolutionCache.delete(oldest);
}

/**
 * Resolves a CID (or CID/path) to a gateway-routed URL, memoized per CID with a
 * TTL and backed by rolling gateway health scores. When phase-136 is off this
 * returns a deterministic first-gateway pick and never touches the cache.
 */
export function resolveCidGateway(
  cid: string,
  opts: { ttlMs?: number; now?: number; force?: boolean } = {},
): CidGatewayResolution {
  const cidPath = normalizeCidPath(cid);
  const now = opts.now ?? Date.now();

  if (!opts.force && !isPhase136Enabled()) {
    const gateway = normalizeGatewayBase(CID_RESOLUTION_GATEWAYS[0]);
    return {
      cid: cidPath,
      url: `${gateway}/${cidPath}`,
      gateway,
      score: 50,
      fromCache: false,
      resolvedAt: now,
      expiresAt: now,
    };
  }

  const parsed = CidResolutionRequestSchema.safeParse({
    cid: cidPath,
    ttlMs: opts.ttlMs,
  });
  if (!parsed.success) {
    throw new CidResolutionError(
      "VALIDATION_FAILED",
      "valid CID or CID path required",
      parsed.error.flatten(),
    );
  }

  const cached = cidResolutionCache.get(cidPath);
  if (cached && cached.expiresAt > now) {
    return {
      cid: cidPath,
      url: cached.url,
      gateway: cached.gateway,
      score: scoreGateway(cached.gateway),
      fromCache: true,
      resolvedAt: cached.resolvedAt,
      expiresAt: cached.expiresAt,
    };
  }

  const { gateway, score } = bestGateway();
  const ttlMs = parsed.data.ttlMs ?? CID_RESOLUTION_DEFAULT_TTL_MS;
  const entry: CidResolutionEntry = {
    gateway,
    url: `${gateway}/${cidPath}`,
    resolvedAt: now,
    expiresAt: now + ttlMs,
  };
  cidResolutionCache.delete(cidPath);
  cidResolutionCache.set(cidPath, entry);
  evictCidResolutionIfNeeded();

  return {
    cid: cidPath,
    url: entry.url,
    gateway,
    score,
    fromCache: false,
    resolvedAt: now,
    expiresAt: entry.expiresAt,
  };
}

/**
 * Feeds a gateway request outcome back into the health model. A failure also
 * invalidates every cached CID currently pinned to that gateway so the next
 * resolution re-picks.
 */
export function recordCidGatewayOutcome(raw: unknown): void {
  const parsed = GatewayOutcomeSchema.safeParse(raw);
  if (!parsed.success) return;
  const gateway = normalizeGatewayBase(parsed.data.gateway);
  const h = gatewayHealth.get(gateway) ?? { ok: 0, fail: 0, ewmaLatencyMs: 0 };
  if (parsed.data.ok) h.ok += 1;
  else h.fail += 1;
  const latency = parsed.data.latencyMs;
  h.ewmaLatencyMs =
    h.ewmaLatencyMs === 0
      ? latency
      : h.ewmaLatencyMs * (1 - GATEWAY_LATENCY_EWMA_ALPHA) +
        latency * GATEWAY_LATENCY_EWMA_ALPHA;
  gatewayHealth.set(gateway, h);

  if (!parsed.data.ok) {
    for (const [cidPath, entry] of cidResolutionCache.entries()) {
      if (entry.gateway === gateway) cidResolutionCache.delete(cidPath);
    }
  }
}

export function getCidGatewayCacheStats(): {
  enabled: boolean;
  entries: number;
  gateways: Array<{ gateway: string; score: number; ok: number; fail: number }>;
} {
  return {
    enabled: isPhase136Enabled(),
    entries: cidResolutionCache.size,
    gateways: CID_RESOLUTION_GATEWAYS.map((raw) => {
      const gateway = normalizeGatewayBase(raw);
      const h = gatewayHealth.get(gateway) ?? { ok: 0, fail: 0, ewmaLatencyMs: 0 };
      return { gateway, score: scoreGateway(gateway), ok: h.ok, fail: h.fail };
    }),
  };
}

/** Test/ops hook to reset process-local phase-136 state. */
export function __resetCidGatewayCacheForTests(): void {
  cidResolutionCache.clear();
  gatewayHealth.clear();
}

// ── Issue #100 (phase-82): signal edit history with version diffing ────────
//
// Edits to a signal's title/body were destructive — the prior text was
// simply overwritten with no audit trail. This module snapshots the
// pre-edit title/body into `signal_versions` before every edit, so history
// is a plain read (no reconstruction), and computes a word-level diff
// on demand between any two snapshots (or a snapshot and the live signal).
//
// Feature flag: phase-82 (NEXT_PUBLIC_FEATURE_PHASE_82 / FEATURE_PHASE_82)
// Rollback: unset the flag → `editSignal`/the history route throw/404;
//           signals remain editable only through whatever pre-82 path
//           existed (none, today). Existing `signal_versions` rows are
//           historical record and are simply no longer appended to.

export function isPhase82Enabled(): boolean {
  return isFeatureEnabled("phase-82");
}

export function flag82RollbackNote(): string {
  return "Rollback phase-82: unset NEXT_PUBLIC_FEATURE_PHASE_82 / FEATURE_PHASE_82 or set to 0/false and restart. editSignal() and the history route become unavailable; existing signal_versions rows remain on disk as an inert audit trail. No data migration to undo.";
}

export class SignalEditError extends Error {
  code: "FLAG_DISABLED" | "NOT_FOUND" | "FORBIDDEN" | "VALIDATION_FAILED" | "CONFLICT";

  constructor(code: SignalEditError["code"], message: string) {
    super(message);
    this.name = "SignalEditError";
    this.code = code;
  }
}

export type SignalVersion = {
  id: string;
  signal_id: string;
  version: number;
  title: string;
  body: string;
  edited_by: string;
  edited_at: number;
};

type SignalVersionRow = {
  id: string;
  signal_id: string;
  version: number;
  title: string;
  body: string;
  edited_by: string;
  edited_at: number;
};

function rowToSignalVersion(row: SignalVersionRow): SignalVersion {
  return {
    id: row.id,
    signal_id: row.signal_id,
    version: row.version,
    title: row.title,
    body: row.body,
    edited_by: row.edited_by,
    edited_at: row.edited_at,
  };
}

export type DiffOp = { type: "equal" | "add" | "remove"; value: string };

/**
 * Word-level LCS diff between two strings. Splits on runs of whitespace
 * (kept as tokens so the reconstructed text is exact), then walks the
 * standard dynamic-programming LCS table and merges adjacent same-type ops.
 * O(n*m) in token count — signal title/body are bounded (see createSignal
 * validation), so this stays well within an interactive request budget.
 */
export function diffWords(oldText: string, newText: string): DiffOp[] {
  const a = oldText.split(/(\s+)/).filter((t) => t.length > 0);
  const b = newText.split(/(\s+)/).filter((t) => t.length > 0);
  const n = a.length;
  const m = b.length;

  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ type: "equal", value: a[i]! });
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      ops.push({ type: "remove", value: a[i]! });
      i++;
    } else {
      ops.push({ type: "add", value: b[j]! });
      j++;
    }
  }
  while (i < n) {
    ops.push({ type: "remove", value: a[i]! });
    i++;
  }
  while (j < m) {
    ops.push({ type: "add", value: b[j]! });
    j++;
  }

  const merged: DiffOp[] = [];
  for (const op of ops) {
    const last = merged[merged.length - 1];
    if (last && last.type === op.type) last.value += op.value;
    else merged.push({ ...op });
  }
  return merged;
}

/** Snapshots the signal's current title/body as the next version, then applies the edit. Only the author may edit. */
export async function editSignal(
  signal_id: string,
  wallet: string,
  patch: { title?: string; body?: string },
  expectedVersion?: number,
): Promise<{ signal: Signal; version: SignalVersion }> {
  if (!isPhase82Enabled()) throw new SignalEditError("FLAG_DISABLED", "phase-82 disabled");
  if (expectedVersion !== undefined && (!Number.isInteger(expectedVersion) || expectedVersion < 1)) {
    throw new SignalEditError("VALIDATION_FAILED", "A valid signal version is required");
  }

  const title = patch.title?.trim();
  const body = patch.body?.trim();
  if (!title && !body) throw new SignalEditError("VALIDATION_FAILED", "Nothing to edit");
  if (title !== undefined && title.length === 0) throw new SignalEditError("VALIDATION_FAILED", "title cannot be empty");
  if (body !== undefined && body.length === 0) throw new SignalEditError("VALIDATION_FAILED", "body cannot be empty");

  const db = getDb();
  db.exec("BEGIN IMMEDIATE");
  try {
    const row = getSignalRow(signal_id);
    if (!row) throw new SignalEditError("NOT_FOUND", "Signal not found");
    if (row.author_wallet !== wallet) throw new SignalEditError("FORBIDDEN", "Only the author can edit this signal");
    const currentVersion = expectedVersion ?? row.version;
    if (row.version !== currentVersion) {
      recordSignalVersionConflict("edit");
      throw new SignalEditError("CONFLICT", "Signal changed; reload before editing again");
    }

    const nextVersion = currentVersion + 1;
    const version: SignalVersion = {
      id: nanoid(10),
      signal_id,
      version: nextVersion,
      title: row.title,
      body: row.body,
      edited_by: wallet,
      edited_at: Date.now(),
    };
    db.prepare(
      `INSERT INTO signal_versions (id, signal_id, version, title, body, edited_by, edited_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(version.id, version.signal_id, version.version, version.title, version.body, version.edited_by, version.edited_at);

    const updated = db.prepare(
      `UPDATE signals
       SET title = COALESCE(?, title), body = COALESCE(?, body), version = ?
       WHERE id = ? AND version = ?`,
    ).run(title ?? null, body ?? null, nextVersion, signal_id, currentVersion);
    if (updated.changes !== 1) {
      recordSignalVersionConflict("edit", { retried: true });
      throw new SignalEditError("CONFLICT", "Signal changed; reload before editing again");
    }

    db.exec("COMMIT");
    const next = await getSignal(signal_id);
    if (!next) throw new SignalEditError("NOT_FOUND", "Signal not found after edit");
    return { signal: next, version };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export async function getSignalVersionHistory(signal_id: string): Promise<SignalVersion[]> {
  const rows = getDb()
    .prepare("SELECT * FROM signal_versions WHERE signal_id = ? ORDER BY version ASC")
    .all(signal_id) as SignalVersionRow[];
  return rows.map(rowToSignalVersion);
}

export type SignalVersionDiffEntry = {
  from_version: number;
  to_version: number | "current";
  edited_by: string;
  edited_at: number;
  title_diff: DiffOp[];
  body_diff: DiffOp[];
};

/** Full history plus a word-diff between every consecutive pair of snapshots, and from the latest snapshot to the live signal. */
export async function getSignalEditHistory(
  signal_id: string,
  options: { sinceVersion?: number; limit?: number } = {},
): Promise<{
  signal: Signal
  versions: SignalVersion[]
  diffs: SignalVersionDiffEntry[]
  hasMore: boolean
  nextSince: number
  currentVersion: number
} | null> {
  const signal = await getSignal(signal_id);
  if (!signal) return null;
  const sinceVersion = Math.max(0, Math.floor(options.sinceVersion ?? 0));
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 50)));
  const rows = getDb()
    .prepare("SELECT * FROM signal_versions WHERE signal_id = ? AND version > ? ORDER BY version ASC LIMIT ?")
    .all(signal_id, sinceVersion, limit + 1) as SignalVersionRow[];
  const hasMore = rows.length > limit;
  const versions = rows.slice(0, limit).map(rowToSignalVersion);
  const lookahead = hasMore ? rowToSignalVersion(rows[limit]!) : undefined;
  const diffVersions = lookahead ? [...versions, lookahead] : versions;

  const diffs: SignalVersionDiffEntry[] = [];
  for (let i = 0; i < versions.length; i++) {
    const from = versions[i]!;
    const to = diffVersions[i + 1];
    diffs.push({
      from_version: from.version,
      to_version: to ? to.version : "current",
      edited_by: (to ?? { edited_by: signal.author_wallet }).edited_by,
      edited_at: to ? to.edited_at : from.edited_at,
      title_diff: diffWords(from.title, to ? to.title : signal.title),
      body_diff: diffWords(from.body, to ? to.body : signal.body),
    });
  }

  return {
    signal,
    versions,
    diffs,
    hasMore,
    nextSince: versions.at(-1)?.version ?? sinceVersion,
    currentVersion: signal.version,
  };
}

// ── Issue #101 (phase-83): emoji-reaction aggregation with rate limits ─────
//
// Signals only had a binary upvote. This module adds a small curated set of
// emoji reactions, toggle-able per (signal, wallet, emoji), with per-wallet
// rate limiting so a single wallet can't hammer the endpoint to spam
// notifications or inflate counts. Aggregation is a GROUP BY over
// `signal_reactions`; "did this wallet react" is a per-viewer lookup layered
// on top so the summary works for both an authenticated viewer and an
// anonymous read.
//
// Feature flag: phase-83 (NEXT_PUBLIC_FEATURE_PHASE_83 / FEATURE_PHASE_83)
// Rollback: unset the flag → the reactions route 404s and
//           `toggleSignalReaction` throws; existing `signal_reactions` rows
//           remain on disk (no migration to undo) but stop being written to.

export function isPhase83Enabled(): boolean {
  return isFeatureEnabled("phase-83");
}

export function flag83RollbackNote(): string {
  return "Rollback phase-83: unset NEXT_PUBLIC_FEATURE_PHASE_83 / FEATURE_PHASE_83 or set to 0/false and restart. Reaction reads/writes become unavailable; existing signal_reactions rows remain on disk as inert history. No data migration to undo.";
}

export const REACTION_EMOJI = ["👍", "❤️", "🔥", "💡", "🎉", "🎯"] as const;
export type ReactionEmoji = (typeof REACTION_EMOJI)[number];

export class SignalReactionError extends Error {
  code: "FLAG_DISABLED" | "VALIDATION_FAILED" | "RATE_LIMITED" | "NOT_FOUND";
  retryAfterMs?: number;

  constructor(code: SignalReactionError["code"], message: string, retryAfterMs?: number) {
    super(message);
    this.name = "SignalReactionError";
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

const REACTION_RATE_LIMIT = 20;
const REACTION_RATE_WINDOW_MS = 60_000;
const reactionRateBuckets = new Map<string, { used: number; resetAt: number }>();

function consumeReactionRateLimit(wallet: string, now: number): { allowed: boolean; retryAfterMs: number } {
  const bucket = reactionRateBuckets.get(wallet);
  if (!bucket || bucket.resetAt <= now) {
    reactionRateBuckets.set(wallet, { used: 1, resetAt: now + REACTION_RATE_WINDOW_MS });
    return { allowed: true, retryAfterMs: 0 };
  }
  if (bucket.used >= REACTION_RATE_LIMIT) {
    return { allowed: false, retryAfterMs: bucket.resetAt - now };
  }
  bucket.used += 1;
  return { allowed: true, retryAfterMs: 0 };
}

/** Test/ops hook to reset process-local phase-83 rate-limit state. */
export function __resetSignalReactionRateLimitForTests(): void {
  reactionRateBuckets.clear();
}

export type SignalReactionSummary = Array<{ emoji: ReactionEmoji; count: number; reacted: boolean }>;

export async function getSignalReactionSummary(
  signal_id: string,
  viewer_wallet?: string,
): Promise<SignalReactionSummary> {
  const db = getDb();
  const counts = db
    .prepare("SELECT emoji, COUNT(*) AS count FROM signal_reactions WHERE signal_id = ? GROUP BY emoji")
    .all(signal_id) as Array<{ emoji: string; count: number }>;
  const mine = viewer_wallet
    ? new Set(
        (db.prepare("SELECT emoji FROM signal_reactions WHERE signal_id = ? AND wallet = ?").all(signal_id, viewer_wallet) as Array<{ emoji: string }>).map(
          (r) => r.emoji,
        ),
      )
    : new Set<string>();

  return REACTION_EMOJI.map((emoji) => ({
    emoji,
    count: counts.find((c) => c.emoji === emoji)?.count ?? 0,
    reacted: mine.has(emoji),
  }));
}

/** Toggles a wallet's reaction on a signal (add if absent, remove if present), subject to a per-wallet rate limit. */
export async function toggleSignalReaction(
  signal_id: string,
  wallet: string,
  emoji: string,
  opts: { conn?: DatabaseSync } = {},
): Promise<{ toggled: "added" | "removed"; summary: SignalReactionSummary }> {
  if (!isPhase83Enabled()) throw new SignalReactionError("FLAG_DISABLED", "phase-83 disabled");
  if (!(REACTION_EMOJI as readonly string[]).includes(emoji)) {
    throw new SignalReactionError("VALIDATION_FAILED", `Unsupported emoji. Allowed: ${REACTION_EMOJI.join(" ")}`);
  }

  const signal = await getSignal(signal_id);
  if (!signal) throw new SignalReactionError("NOT_FOUND", "Signal not found");

  const now = Date.now();
  const rl = consumeReactionRateLimit(wallet, now);
  if (!rl.allowed) throw new SignalReactionError("RATE_LIMITED", "Too many reactions, slow down", rl.retryAfterMs);

  const db = opts.conn ?? getDb();
  let toggled: "added" | "removed";
  db.exec("BEGIN IMMEDIATE");
  try {
    const existing = db
      .prepare("SELECT id FROM signal_reactions WHERE signal_id = ? AND wallet = ? AND emoji = ?")
      .get(signal_id, wallet, emoji) as { id: string } | undefined;

    if (existing) {
      db.prepare("DELETE FROM signal_reactions WHERE id = ?").run(existing.id);
      toggled = "removed";
    } else {
      db.prepare(
        "INSERT INTO signal_reactions (id, signal_id, wallet, emoji, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run(nanoid(10), signal_id, wallet, emoji, now);
      toggled = "added";
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }

  const summary = await getSignalReactionSummary(signal_id, wallet);
  return { toggled, summary };
}

/**
 * phase-167 / Spike 634: Export authored signals, replies, and reactions for GDPR Article 20 data portability.
 */
export async function exportSignalsForWallet(wallet: string): Promise<{
  signals: Array<Record<string, unknown>>;
  replies: Array<Record<string, unknown>>;
  reactions: Array<Record<string, unknown>>;
}> {
  const db = getDb();
  const signals = db
    .prepare("SELECT id, channel, title, body, status, created_at, updated_at FROM signals WHERE author_wallet = ?")
    .all(wallet) as Array<Record<string, unknown>>;

  const replies = db
    .prepare("SELECT id, signal_id, body, created_at FROM signal_replies WHERE author_wallet = ?")
    .all(wallet) as Array<Record<string, unknown>>;

  const reactions = db
    .prepare("SELECT signal_id, emoji, created_at FROM signal_reactions WHERE wallet = ?")
    .all(wallet) as Array<Record<string, unknown>>;

  return { signals, replies, reactions };
}


