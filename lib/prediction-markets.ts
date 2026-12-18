import { getDb } from "@/lib/sqlite-db";
import { incSecurityCounter } from "@/lib/security-counters";
import { isFeatureEnabled } from "@/lib/feature-flags";
import { createHash, randomUUID } from "node:crypto";

export type PredictionMarket = {
  id: string;
  question: string;
  category: string;
  collectionId: number | null;
  outcomeYesPool: string;
  outcomeNoPool: string;
  status: "active" | "resolved" | "cancelled";
  resolvedOutcome: "YES" | "NO" | null;
  closesAt: number;
  createdAt: number;
  creatorWallet?: string | null;
  version?: number;
  resolutionState?: "open" | "proposed" | "challenged" | "resolved";
  proposedOutcome?: "YES" | "NO" | null;
  challengeDeadline?: number | null;
  evidenceCid?: string | null;
  pollYes?: number;
  pollNo?: number;
};

const RESOLUTION_CHALLENGE_WINDOW_MS = 24 * 60 * 60 * 1000;
const RESOLUTION_POLL_WINDOW_MS = 24 * 60 * 60 * 1000;

export function isPredictionDisputeEnabled(): boolean {
  return isFeatureEnabled("phase-197");
}

function migrateLegacyPredictionRows(): void {
  if (!isPredictionDisputeEnabled()) return;
  const db = getDb();
  const rows = db.prepare(`SELECT id, created_at FROM prediction_markets
    WHERE id NOT IN (SELECT market_id FROM prediction_market_migrations)`).all() as Array<{ id: string; created_at: number }>;
  const migrate = db.prepare(`UPDATE prediction_markets SET version = 1,
    resolution_state = CASE WHEN status = 'resolved' THEN 'resolved' ELSE 'open' END,
    finalized_at = CASE WHEN status = 'resolved' THEN created_at ELSE NULL END
    WHERE id = ?`);
  const mark = db.prepare("INSERT OR IGNORE INTO prediction_market_migrations (market_id, migrated_at) VALUES (?, ?)");
  const now = Date.now();
  for (const row of rows) {
    migrate.run(row.id);
    mark.run(row.id, now);
  }
}

export function isPredictionResolutionReady(): boolean {
  if (!isPredictionDisputeEnabled()) return false;
  try {
    if (!isFeatureEnabled("phase-176")) return false;
    getDb().exec(`CREATE TABLE IF NOT EXISTS analytics_events (
      event_id TEXT PRIMARY KEY,
      surface TEXT NOT NULL,
      stage TEXT NOT NULL,
      wallet TEXT,
      session_id TEXT,
      metadata TEXT,
      ts INTEGER NOT NULL
    )`);
    getDb().prepare("SELECT event_id FROM analytics_events LIMIT 0").all();
    return true;
  } catch {
    return false;
  }
}

function recordResolutionDecision(marketId: string, stage: string, reason: string): boolean {
  if (!isPredictionResolutionReady()) return false;
  try {
    const eventId = createHash("sha256").update(`prediction_resolution|${marketId}|${stage}|${reason}`).digest("hex");
    getDb().prepare(`INSERT OR IGNORE INTO analytics_events
      (event_id, surface, stage, wallet, session_id, metadata, ts)
      VALUES (?, 'prediction_resolution', ?, NULL, NULL, ?, ?)`)
      .run(eventId, stage, JSON.stringify({ marketId, reason }), Date.now());
      const stored = getDb().prepare("SELECT event_id FROM analytics_events WHERE event_id = ?").get(eventId);
      return Boolean(stored);
  } catch {
    return false;
  }
}

type ResolutionLogEntry = {
  version: number;
  action: "proposed" | "challenged" | "voted" | "resolved";
  actor: string;
  outcome: "YES" | "NO" | null;
  evidenceCid: string | null;
  at: number;
  previousHash: string;
  hash: string;
};

function appendResolutionLog(raw: string | null | undefined, entry: Omit<ResolutionLogEntry, "previousHash" | "hash">): string {
  const log = JSON.parse(raw || "[]") as ResolutionLogEntry[];
  const previousHash = log.at(-1)?.hash ?? "0".repeat(64);
  const canonical = { ...entry, previousHash };
  const hash = createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
  log.push({ ...canonical, hash });
  return JSON.stringify(log);
}

function validateExpectedVersion(actual: number, expected: number): boolean {
  return Number.isSafeInteger(expected) && expected > 0 && actual === expected;
}

function validEvidenceCid(cid: string): boolean {
  return /^(bafy[a-z2-7]{20,}|Qm[1-9A-HJ-NP-Za-km-z]{44})$/.test(cid);
}

export type PredictionPosition = {
  id: string;
  marketId: string;
  wallet: string;
  outcome: "YES" | "NO";
  amountStroops: string;
  shares: number;
  claimed: boolean;
  createdAt: number;
};

/**
 * Creates a new binary prediction market on drop outcomes.
 */
export function createPredictionMarket(
  question: string,
  category = "drop_outcome",
  closesAt: number,
  collectionId: number | null = null,
  initialSeedStroops = 10_000_000n, // 1 PHASELQ initial seed pool
  nowMs = Date.now(),
  creatorWallet: string | null = null,
): PredictionMarket {
  const id = `pred_${randomUUID().slice(0, 12)}`;
  const seedHalf = (initialSeedStroops / 2n).toString();
  const normCreator = creatorWallet?.trim().toLowerCase() || null;

  const db = getDb();
  migrateLegacyPredictionRows();
  db.prepare(`
    INSERT INTO prediction_markets (id, question, category, collection_id, outcome_yes_pool, outcome_no_pool, status, resolved_outcome, closes_at, created_at, creator_wallet, version, resolution_state)
    VALUES (?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, ?, 1, 'open')
  `).run(
    id,
    question,
    category,
    collectionId,
    seedHalf,
    seedHalf,
    closesAt,
    nowMs,
    normCreator,
  );

  incSecurityCounter("prediction_market_created");

  return {
    id,
    question,
    category,
    collectionId,
    outcomeYesPool: seedHalf,
    outcomeNoPool: seedHalf,
    status: "active",
    resolvedOutcome: null,
    closesAt,
    createdAt: nowMs,
    creatorWallet: normCreator,
    version: 1,
    resolutionState: "open",
  };
}

/**
 * Purchases prediction market outcome shares.
 */
export function buyPredictionShares(
  marketId: string,
  wallet: string,
  outcome: "YES" | "NO",
  amountStroops: bigint,
  nowMs = Date.now(),
): { ok: boolean; position?: PredictionPosition; error?: string } {
  if (amountStroops <= 0n) return { ok: false, error: "amountStroops must be positive" };
  const normWallet = wallet.trim().toLowerCase();

  const db = getDb();
  migrateLegacyPredictionRows();
  const market = db.prepare("SELECT * FROM prediction_markets WHERE id = ?").get(marketId) as any;
  if (!market) return { ok: false, error: "Market not found" };
  if (market.status !== "active") return { ok: false, error: `Market is ${market.status}` };
  if (isPredictionDisputeEnabled() && market.resolution_state !== "open") {
    return { ok: false, error: "Betting is paused during resolution" };
  }
  if (nowMs >= Number(market.closes_at)) return { ok: false, error: "Market is closed for betting" };

  const yesPool = BigInt(market.outcome_yes_pool || "0");
  const noPool = BigInt(market.outcome_no_pool || "0");
  const totalPool = yesPool + noPool;

  // Parimutuel pricing: shares awarded based on inverse pool probability at entry
  const targetPool = outcome === "YES" ? yesPool : noPool;
  const currentRatio = targetPool > 0n ? Number(totalPool) / Number(targetPool) : 2.0;
  const shares = Math.round((Number(amountStroops) / 10_000_000) * currentRatio * 1000) / 1000;

  const posId = `pos_${randomUUID().slice(0, 12)}`;

  db.prepare(`
    INSERT INTO prediction_positions (id, market_id, wallet, outcome, amount_stroops, shares, claimed, created_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?)
  `).run(
    posId,
    marketId,
    normWallet,
    outcome,
    amountStroops.toString(),
    shares,
    nowMs,
  );

  // Update pool sizes
  if (outcome === "YES") {
    db.prepare("UPDATE prediction_markets SET outcome_yes_pool = ? WHERE id = ?").run(
      (yesPool + amountStroops).toString(),
      marketId,
    );
  } else {
    db.prepare("UPDATE prediction_markets SET outcome_no_pool = ? WHERE id = ?").run(
      (noPool + amountStroops).toString(),
      marketId,
    );
  }

  incSecurityCounter("prediction_position_opened");

  return {
    ok: true,
    position: {
      id: posId,
      marketId,
      wallet: normWallet,
      outcome,
      amountStroops: amountStroops.toString(),
      shares,
      claimed: false,
      createdAt: nowMs,
    },
  };
}

/**
 * Resolves a prediction market with verified outcome.
 */
export function resolvePredictionMarket(
  marketId: string,
  winningOutcome: "YES" | "NO",
  actorWallet?: string,
  expectedVersion?: number,
  nowMs = Date.now(),
): { ok: boolean; error?: string } {
  const db = getDb();
  migrateLegacyPredictionRows();
  const market = db.prepare("SELECT * FROM prediction_markets WHERE id = ?").get(marketId) as any;
  if (!market) return { ok: false, error: "Market not found" };
  if (market.status !== "active") return { ok: false, error: `Market is already ${market.status}` };

  if (isPredictionDisputeEnabled()) {
    if (!isPredictionResolutionReady()) {
      incSecurityCounter("prediction_resolution_rejected", 1, "warehouse_unavailable");
      return { ok: false, error: "Resolution service unavailable" };
    }
    const actor = actorWallet?.trim().toLowerCase();
    if (!actor || !market.creator_wallet || actor !== market.creator_wallet) {
      incSecurityCounter("prediction_resolution_rejected", 1, "unauthorized");
      return { ok: false, error: "Only the authenticated market creator may propose a resolution" };
    }
    if (!validateExpectedVersion(Number(market.version), expectedVersion ?? 0)) {
      incSecurityCounter("prediction_resolution_rejected", 1, "version_conflict");
      return { ok: false, error: "Resolution version conflict" };
    }
    if (nowMs < Number(market.closes_at)) {
      incSecurityCounter("prediction_resolution_rejected", 1, "challenge_closed");
      return { ok: false, error: "Market must close before resolution proposal" };
    }
    const nextVersion = Number(market.version) + 1;
    const resolutionLog = appendResolutionLog(market.resolution_log_json, {
      version: nextVersion,
      action: "proposed",
      actor,
      outcome: winningOutcome,
      evidenceCid: null,
      at: nowMs,
    });
    const result = db.prepare(`
      UPDATE prediction_markets
      SET resolution_state = 'proposed', proposed_outcome = ?, proposal_version = ?,
          proposed_at = ?, challenge_deadline = ?, version = ?, resolution_log_json = ?
      WHERE id = ? AND version = ? AND status = 'active' AND resolution_state = 'open'
    `).run(winningOutcome, nextVersion, nowMs, nowMs + RESOLUTION_CHALLENGE_WINDOW_MS,
      nextVersion, resolutionLog, marketId, market.version);
    if (result.changes !== 1) {
      incSecurityCounter("prediction_resolution_rejected", 1, "version_conflict");
      return { ok: false, error: "Resolution version conflict" };
    }
    incSecurityCounter("prediction_resolution_transition", 1, "proposed");
    if (!recordResolutionDecision(marketId, "proposed", winningOutcome)) {
      db.prepare(`UPDATE prediction_markets SET resolution_state = 'open', proposed_outcome = NULL,
        proposal_version = NULL, proposed_at = NULL, challenge_deadline = NULL, version = ?, resolution_log_json = '[]'
        WHERE id = ? AND version = ?`).run(Number(market.version), marketId, nextVersion);
      incSecurityCounter("prediction_resolution_rejected", 1, "warehouse_unavailable");
      return { ok: false, error: "Resolution service unavailable" };
    }
    return { ok: true };
  }

  db.prepare(`
    UPDATE prediction_markets
    SET status = 'resolved', resolved_outcome = ?, resolution_state = 'resolved', version = version + 1
    WHERE id = ?
  `).run(winningOutcome, marketId);

  incSecurityCounter("prediction_market_resolved");
  return { ok: true };
}

export function challengePredictionResolution(params: {
  marketId: string;
  wallet: string;
  evidenceCid: string;
  expectedVersion: number;
  nowMs?: number;
}): { ok: boolean; error?: string; version?: number } {
  if (!isPredictionDisputeEnabled()) return { ok: false, error: "Dispute resolution disabled" };
  if (!isPredictionResolutionReady()) return { ok: false, error: "Resolution service unavailable" };
  if (!validEvidenceCid(params.evidenceCid)) return { ok: false, error: "Invalid evidence CID" };
  const wallet = params.wallet.trim().toLowerCase();
  const now = params.nowMs ?? Date.now();
  const db = getDb();
  migrateLegacyPredictionRows();
  const market = db.prepare("SELECT * FROM prediction_markets WHERE id = ?").get(params.marketId) as any;
  if (!market) return { ok: false, error: "Market not found" };
  if (market.resolution_state !== "proposed" || now > Number(market.challenge_deadline)) {
    incSecurityCounter("prediction_resolution_rejected", 1, "challenge_closed");
    return { ok: false, error: "Challenge window is closed" };
  }
  if (wallet === market.creator_wallet) {
    incSecurityCounter("prediction_resolution_rejected", 1, "self_challenge");
    return { ok: false, error: "Creator cannot challenge their own proposal" };
  }
  if (!validateExpectedVersion(Number(market.version), params.expectedVersion)) {
    incSecurityCounter("prediction_resolution_rejected", 1, "version_conflict");
    return { ok: false, error: "Resolution version conflict" };
  }
  const nextVersion = Number(market.version) + 1;
  const resolutionLog = appendResolutionLog(market.resolution_log_json, {
    version: nextVersion,
    action: "challenged",
    actor: wallet,
    outcome: null,
    evidenceCid: params.evidenceCid,
    at: now,
  });
  const result = db.prepare(`
    UPDATE prediction_markets
    SET resolution_state = 'challenged', evidence_cid = ?, poll_yes = 0, poll_no = 0,
        poll_closes_at = ?, version = ?, resolution_log_json = ?
    WHERE id = ? AND version = ? AND resolution_state = 'proposed' AND challenge_deadline >= ?
  `).run(params.evidenceCid, now + RESOLUTION_POLL_WINDOW_MS, nextVersion, resolutionLog,
    params.marketId, market.version, now);
  if (result.changes !== 1) {
    incSecurityCounter("prediction_resolution_rejected", 1, "version_conflict");
    return { ok: false, error: "Resolution version conflict" };
  }
  incSecurityCounter("prediction_resolution_transition", 1, "challenged");
  if (!recordResolutionDecision(params.marketId, "challenged", "evidence_submitted")) {
    db.prepare(`UPDATE prediction_markets SET resolution_state = 'proposed', evidence_cid = NULL, poll_yes = 0, poll_no = 0,
      poll_closes_at = NULL, version = ?, resolution_log_json = ? WHERE id = ? AND version = ?`)
      .run(Number(market.version), market.resolution_log_json, params.marketId, nextVersion);
    incSecurityCounter("prediction_resolution_rejected", 1, "warehouse_unavailable");
    return { ok: false, error: "Resolution service unavailable" };
  }
  return { ok: true, version: nextVersion };
}

export function castPredictionResolutionVote(params: {
  marketId: string;
  wallet: string;
  outcome: "YES" | "NO";
  expectedVersion: number;
  nowMs?: number;
}): { ok: boolean; error?: string; version?: number } {
  if (!isPredictionDisputeEnabled()) return { ok: false, error: "Dispute resolution disabled" };
  if (!isPredictionResolutionReady()) return { ok: false, error: "Resolution service unavailable" };
  const wallet = params.wallet.trim().toLowerCase();
  const now = params.nowMs ?? Date.now();
  const db = getDb();
  migrateLegacyPredictionRows();
  const market = db.prepare("SELECT * FROM prediction_markets WHERE id = ?").get(params.marketId) as any;
  if (!market) return { ok: false, error: "Market not found" };
  if (market.resolution_state !== "challenged" || now >= Number(market.poll_closes_at)) {
    incSecurityCounter("prediction_resolution_rejected", 1, "poll_closed");
    return { ok: false, error: "Resolution poll is closed" };
  }
  if (!validateExpectedVersion(Number(market.version), params.expectedVersion)) {
    incSecurityCounter("prediction_resolution_rejected", 1, "version_conflict");
    return { ok: false, error: "Resolution version conflict" };
  }
  const nextVersion = Number(market.version) + 1;
  const resolutionLog = appendResolutionLog(market.resolution_log_json, {
    version: nextVersion,
    action: "voted",
    actor: wallet,
    outcome: params.outcome,
    evidenceCid: null,
    at: now,
  });
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      const update = db.prepare(`
        UPDATE prediction_markets SET poll_yes = poll_yes + ?, poll_no = poll_no + ?,
          version = ?, resolution_log_json = ?
        WHERE id = ? AND version = ? AND resolution_state = 'challenged' AND poll_closes_at > ?
      `).run(params.outcome === "YES" ? 1 : 0, params.outcome === "NO" ? 1 : 0,
        nextVersion, resolutionLog, params.marketId, market.version, now);
      if (update.changes !== 1) throw new Error("version_conflict");
      db.prepare(`INSERT INTO prediction_resolution_votes (market_id, voter_wallet, outcome, version, created_at)
        VALUES (?, ?, ?, ?, ?)`).run(params.marketId, wallet, params.outcome, nextVersion, now);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } catch (error) {
    const reason = String(error).includes("UNIQUE") ? "duplicate_vote" : "version_conflict";
    incSecurityCounter("prediction_resolution_rejected", 1, reason);
    return { ok: false, error: reason === "duplicate_vote" ? "Wallet has already voted" : "Resolution version conflict" };
  }
  incSecurityCounter("prediction_resolution_transition", 1, "voted");
  if (!recordResolutionDecision(params.marketId, "vote", params.outcome)) {
    try {
      db.exec("BEGIN IMMEDIATE");
      db.prepare("DELETE FROM prediction_resolution_votes WHERE market_id = ? AND voter_wallet = ?").run(params.marketId, wallet);
      db.prepare(`UPDATE prediction_markets SET poll_yes = ?, poll_no = ?, version = ?, resolution_log_json = ?
        WHERE id = ? AND version = ?`).run(Number(market.poll_yes), Number(market.poll_no), Number(market.version),
        market.resolution_log_json, params.marketId, nextVersion);
      db.exec("COMMIT");
    } catch {
      db.exec("ROLLBACK");
    }
    incSecurityCounter("prediction_resolution_rejected", 1, "warehouse_unavailable");
    return { ok: false, error: "Resolution service unavailable" };
  }
  return { ok: true, version: nextVersion };
}

export function finalizePredictionResolution(params: {
  marketId: string;
  expectedVersion: number;
  nowMs?: number;
}): { ok: boolean; error?: string; outcome?: "YES" | "NO"; version?: number } {
  if (!isPredictionDisputeEnabled()) return { ok: false, error: "Dispute resolution disabled" };
  if (!isPredictionResolutionReady()) return { ok: false, error: "Resolution service unavailable" };
  const now = params.nowMs ?? Date.now();
  const db = getDb();
  migrateLegacyPredictionRows();
  const market = db.prepare("SELECT * FROM prediction_markets WHERE id = ?").get(params.marketId) as any;
  if (!market) return { ok: false, error: "Market not found" };
  if (market.resolution_state === "proposed" && now >= Number(market.challenge_deadline)) {
    if (!validateExpectedVersion(Number(market.version), params.expectedVersion)) {
      return { ok: false, error: "Resolution version conflict" };
    }
      return completePredictionResolution(db, market, market.proposed_outcome, "creator", now);
  }
  if (market.resolution_state !== "challenged" || now < Number(market.poll_closes_at)) {
    incSecurityCounter("prediction_resolution_rejected", 1, "poll_open");
    return { ok: false, error: "Resolution poll is still open" };
  }
  if (!validateExpectedVersion(Number(market.version), params.expectedVersion)) {
    incSecurityCounter("prediction_resolution_rejected", 1, "version_conflict");
    return { ok: false, error: "Resolution version conflict" };
  }
  if (Number(market.poll_yes) === Number(market.poll_no)) {
    incSecurityCounter("prediction_resolution_rejected", 1, "poll_tied");
    return { ok: false, error: "Resolution poll is tied" };
  }
  const outcome = Number(market.poll_yes) > Number(market.poll_no) ? "YES" : "NO";
  return completePredictionResolution(db, market, outcome, "poll", now);
}

function completePredictionResolution(db: ReturnType<typeof getDb>, market: any, outcome: "YES" | "NO", actor: string, now: number) {
  const nextVersion = Number(market.version) + 1;
  const resolutionLog = appendResolutionLog(market.resolution_log_json, {
    version: nextVersion,
    action: "resolved",
    actor,
    outcome,
    evidenceCid: market.evidence_cid ?? null,
    at: now,
  });
  const result = db.prepare(`
    UPDATE prediction_markets
    SET status = 'resolved', resolved_outcome = ?, poll_outcome = ?, resolution_state = 'resolved',
        version = ?, finalized_at = ?, resolution_log_json = ?
    WHERE id = ? AND version = ? AND status = 'active'
      AND resolution_state IN ('proposed', 'challenged')
  `).run(outcome, actor === "poll" ? outcome : null, nextVersion, now, resolutionLog, market.id, market.version);
  if (result.changes !== 1) {
    incSecurityCounter("prediction_resolution_rejected", 1, "version_conflict");
    return { ok: false, error: "Resolution version conflict" };
  }
  incSecurityCounter("prediction_market_resolved");
  incSecurityCounter("prediction_resolution_transition", 1, "resolved");
  if (!recordResolutionDecision(market.id, "resolved", outcome)) {
    db.prepare(`UPDATE prediction_markets SET status = 'active', resolved_outcome = NULL, poll_outcome = NULL,
      resolution_state = ?, version = ?, finalized_at = NULL, resolution_log_json = ? WHERE id = ? AND version = ?`)
      .run(market.resolution_state, Number(market.version), market.resolution_log_json, market.id, nextVersion);
    incSecurityCounter("prediction_resolution_rejected", 1, "warehouse_unavailable");
    return { ok: false, error: "Resolution service unavailable" };
  }
  return { ok: true, outcome, version: nextVersion };
}

export function getPredictionResolutionLog(marketId: string): ResolutionLogEntry[] {
  const db = getDb();
  const row = db.prepare("SELECT resolution_log_json FROM prediction_markets WHERE id = ?").get(marketId) as any;
  return row ? JSON.parse(row.resolution_log_json || "[]") : [];
}

export function verifyPredictionResolutionLog(marketId: string): boolean {
  const log = getPredictionResolutionLog(marketId);
  let previousHash = "0".repeat(64);
  for (const entry of log) {
    const { hash, ...canonical } = entry;
    if (canonical.previousHash !== previousHash || createHash("sha256").update(JSON.stringify(canonical)).digest("hex") !== hash) return false;
    previousHash = hash;
  }
  return true;
}

/**
 * Claims winnings for a winning position after market resolution.
 */
export function claimPredictionPayout(
  positionId: string,
  wallet: string,
): { ok: boolean; payoutStroops?: string; error?: string } {
  const normWallet = wallet.trim().toLowerCase();
  const db = getDb();

  const pos = db.prepare("SELECT * FROM prediction_positions WHERE id = ?").get(positionId) as any;
  if (!pos) return { ok: false, error: "Position not found" };
  if (pos.wallet !== normWallet) return { ok: false, error: "Wallet does not own position" };
  if (pos.claimed === 1) return { ok: false, error: "Position payout already claimed" };

  const market = db.prepare("SELECT * FROM prediction_markets WHERE id = ?").get(pos.market_id) as any;
  if (!market || market.status !== "resolved") {
    return { ok: false, error: "Market is not resolved yet" };
  }

  if (market.resolved_outcome !== pos.outcome) {
    return { ok: false, error: "Position was on the losing outcome" };
  }

  const yesPool = BigInt(market.outcome_yes_pool || "0");
  const noPool = BigInt(market.outcome_no_pool || "0");
  const totalPool = yesPool + noPool;
  const winningPool = market.resolved_outcome === "YES" ? yesPool : noPool;

  // phase-197 uses the stated share-based distribution with integer arithmetic.
  let payoutStroops = 0n;
  if (isPredictionDisputeEnabled()) {
    const winningShares = db.prepare(`SELECT COALESCE(SUM(shares), 0) AS total FROM prediction_positions
      WHERE market_id = ? AND outcome = ?`).get(pos.market_id, market.resolved_outcome) as any;
    const winningSharesMilli = BigInt(Math.round(Number(winningShares.total) * 1000));
    const positionSharesMilli = BigInt(Math.round(Number(pos.shares) * 1000));
    if (winningSharesMilli > 0n) payoutStroops = (positionSharesMilli * totalPool) / winningSharesMilli;
  } else if (winningPool > 0n) {
    payoutStroops = (BigInt(pos.amount_stroops) * totalPool) / winningPool;
  }

  const claimed = db.prepare("UPDATE prediction_positions SET claimed = 1 WHERE id = ? AND claimed = 0").run(positionId);
  if (claimed.changes !== 1) return { ok: false, error: "Position payout already claimed" };
  incSecurityCounter("prediction_payout_claimed");

  return { ok: true, payoutStroops: payoutStroops.toString() };
}

/**
 * Lists prediction markets.
 */
export function listPredictionMarkets(status?: string): PredictionMarket[] {
  const db = getDb();
  const query = status
    ? db.prepare("SELECT * FROM prediction_markets WHERE status = ? ORDER BY created_at DESC").all(status)
    : db.prepare("SELECT * FROM prediction_markets ORDER BY created_at DESC").all();

  return (query as any[]).map((m) => ({
    id: m.id,
    question: m.question,
    category: m.category,
    collectionId: m.collection_id ? Number(m.collection_id) : null,
    outcomeYesPool: m.outcome_yes_pool,
    outcomeNoPool: m.outcome_no_pool,
    status: m.status,
    resolvedOutcome: m.resolved_outcome,
    closesAt: Number(m.closes_at),
    createdAt: Number(m.created_at),
    creatorWallet: m.creator_wallet ?? null,
    version: Number(m.version ?? 1),
    resolutionState: m.resolution_state ?? (m.status === "resolved" ? "resolved" : "open"),
    proposedOutcome: m.proposed_outcome ?? null,
    challengeDeadline: m.challenge_deadline === null || m.challenge_deadline === undefined ? null : Number(m.challenge_deadline),
    evidenceCid: m.evidence_cid ?? null,
    pollYes: Number(m.poll_yes ?? 0),
    pollNo: Number(m.poll_no ?? 0),
  }));
}

/**
 * Retrieves positions for a wallet.
 */
export function getPositionsForWallet(wallet: string): PredictionPosition[] {
  const db = getDb();
  const rows = db.prepare("SELECT * FROM prediction_positions WHERE wallet = ? ORDER BY created_at DESC").all(wallet.toLowerCase()) as any[];

  return rows.map((r) => ({
    id: r.id,
    marketId: r.market_id,
    wallet: r.wallet,
    outcome: r.outcome,
    amountStroops: r.amount_stroops,
    shares: Number(r.shares),
    claimed: r.claimed === 1,
    createdAt: Number(r.created_at),
  }));
}
