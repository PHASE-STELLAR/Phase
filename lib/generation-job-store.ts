/**
 * Persistent generation job store for async Nano Banana image generation.
 *
 * Jobs are keyed by settlement transaction hash (txHash) so the client can poll
 * by the payment proof it already holds. Each job records the full pipeline
 * state from submission through to webhook completion or failure.
 *
 * Dead-letter queue (DLQ): failed webhook callbacks and generation errors are
 * appended to a separate sidecar for operator review and retry.
 *
 * Storage: .data/generation-jobs.json and .data/generation-dlq.json
 * (falls back to /tmp on Vercel where project dir is read-only).
 */

import { randomUUID } from "node:crypto";
import { readStore, updateStore } from "@/lib/json-store";
import {
  isAnalyticsWarehouseEnabled,
  recordWarehouseEvent,
} from "@/lib/analytics-warehouse";

// ─── Types ────────────────────────────────────────────────────────────────────

export type GenerationJobStatus =
  | "pending" // job created, NanoBanana task submitted
  | "processing" // NanoBanana is working (webhook not yet received)
  | "webhook_received" // webhook delivered — pipeline continuing (IPFS, mint)
  | "completed" // full pipeline succeeded
  | "failed"; // terminal failure

export type GenerationJob = {
  /** Unique job id (UUID) */
  id: string;
  /** NanoBanana taskId returned at submission */
  taskId: string;
  /** Settlement tx hash — primary lookup key */
  txHash: string;
  /** Payer wallet address */
  payerAddress?: string;
  /** User prompt */
  prompt: string;
  /** Image style mode forwarded from forge UI */
  imageStyleMode?: string;
  /** Collection id (optional) */
  collectionId?: number;
  /** Output language */
  lang?: string;
  status: GenerationJobStatus;
  /** Resolved image URL (NanoBanana CDN URL) */
  imageUrl?: string;
  /** Full pipeline result (available when status === 'completed') */
  result?: {
    imageUrl: string;
    image_url: string;
    lore: string;
    metadataStandard: string;
    image_source: string;
    metadataUri?: string;
    cid?: string | null;
  };
  /** Human-readable error detail */
  error?: string;
  /** x-correlation-id of the forge request that created the job (spike 518). */
  correlationId?: string;
  /**
   * Webhook continuation (spike 518 / phase-292). Only the holder of
   * `continuationToken` may checkpoint or finish the job; a resumed run gets
   * a new token, which fences out the run it replaced.
   */
  continuationToken?: string;
  continuationLeaseExpiresAt?: number;
  /** Number of times a continuation was started (first run + resumes). */
  continuationRuns?: number;
  /** Per-step checkpoints so a resumed continuation never repeats a step. */
  checkpoint?: GenerationCheckpoint;
  /** ISO timestamp of last webhook delivery attempt */
  lastWebhookAt?: number;
  /** Number of webhook callback deliveries received */
  webhookDeliveries: number;
  /**
   * Optimistic-concurrency version (#732).
   * Incremented on every write; callers that supply an `expectedVersion` guard
   * will only proceed if this value still matches, preventing two workers from
   * completing the same job or overwriting each other's status update.
   */
  version: number;
  /**
   * Worker lease (#732).
   * Set to `Date.now() + LEASE_TTL_MS` when a worker claims the job.
   * A second worker must not claim a job whose lease has not expired.
   * A reaper can reclaim stale leases after `LEASE_TTL_MS` milliseconds.
   */
  leaseExpiresAt?: number;
  createdAt: number;
  updatedAt: number;
};

export type GenerationCheckpoint = {
  lore?: string;
  metadataUri?: string;
  cid?: string | null;
  /**
   * `started` is written before the mint is sent and `done` after it returns.
   * A resumed run that finds `started` cannot know whether the mint landed, so
   * it does not mint again: the job stays open and is dead-lettered as
   * `mint_uncertain` for reconciliation.
   */
  mint?: "started" | "done" | "uncertain";
  mintTxHash?: string | null;
};

export type GenerationDlqEntry = {
  id: string;
  jobId?: string;
  correlationId?: string;
  txHash?: string;
  taskId?: string;
  source: string;
  receivedAt: number;
  errorType:
    | "webhook_sig_invalid"
    | "webhook_parse_error"
    | "pipeline_failed"
    | "mint_uncertain"
    | "unknown";
  errorMessage: string;
  rawPayload?: unknown;
};

// ─── Store I/O ────────────────────────────────────────────────────────────────

type JobStore = Record<string, GenerationJob>;
type DlqStore = Record<string, GenerationDlqEntry>;

/**
 * Every read→modify→write cycle goes through `updateStore` (lib/json-store.ts),
 * which holds the sidecar's lock for the read AND the write and replaces the
 * file atomically (temp file + rename). The previous hand-rolled queue wrote
 * with a plain `writeFile` (a crash mid-write truncated the store) and the DLQ
 * append was not serialised at all, so concurrent failures lost entries.
 * A corrupt file now fails the write instead of being replaced by `{}`.
 */
async function readJobStore(): Promise<JobStore> {
  try {
    return await readStore<JobStore>("generationJobs", () => ({}));
  } catch {
    return {};
  }
}

async function readDlqStore(): Promise<DlqStore> {
  try {
    return await readStore<DlqStore>("generationDlq", () => ({}));
  } catch {
    return {};
  }
}

/** Prunes expired entries in place, so the locked write drops them too. */
function pruneInPlace<T>(store: Record<string, T>, pruned: Record<string, T>): Record<string, T> {
  for (const key of Object.keys(store)) {
    if (!(key in pruned)) delete store[key];
  }
  return store;
}

function mutateJobs<R>(fn: (store: JobStore) => R | Promise<R>): Promise<R> {
  return updateStore<JobStore, R>("generationJobs", (store) => fn(pruneInPlace(store, pruneJobs(store))));
}

function mutateDlq<R>(fn: (store: DlqStore) => R | Promise<R>): Promise<R> {
  return updateStore<DlqStore, R>("generationDlq", (store) => fn(pruneInPlace(store, pruneDlq(store))));
}

// ─── Pruning ──────────────────────────────────────────────────────────────────

/** TTL for completed/failed jobs: 4 hours. Pending jobs kept longer (24h). */
const COMPLETED_TTL_MS = 4 * 60 * 60 * 1000;
const PENDING_TTL_MS = 24 * 60 * 60 * 1000;
const DLQ_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

function pruneJobs(store: JobStore): JobStore {
  const now = Date.now();
  const out: JobStore = {};
  for (const [k, job] of Object.entries(store)) {
    const ttl =
      job.status === "completed" || job.status === "failed"
        ? COMPLETED_TTL_MS
        : PENDING_TTL_MS;
    if (now - job.updatedAt < ttl) out[k] = job;
  }
  return out;
}

function pruneDlq(store: DlqStore): DlqStore {
  const now = Date.now();
  const out: DlqStore = {};
  for (const [k, entry] of Object.entries(store)) {
    if (now - entry.receivedAt < DLQ_TTL_MS) out[k] = entry;
  }
  return out;
}

// ─── Lease / version constants ────────────────────────────────────────────────

/** How long a worker holds exclusive claim on a job before the lease can be reclaimed. */
const LEASE_TTL_MS = 60_000; // 60 seconds

// ─── Job CRUD ─────────────────────────────────────────────────────────────────

export type CreateJobInput = {
  taskId: string;
  txHash: string;
  prompt: string;
  payerAddress?: string;
  imageStyleMode?: string;
  collectionId?: number;
  lang?: string;
  correlationId?: string;
};

const WAREHOUSE_STAGE: Record<string, string> = {
  completed: "forge_completed",
  failed: "forge_failed",
  webhook_received: "webhook_received",
  processing: "forge_polling",
};

function recordStatusChange(job: GenerationJob, patch: { status?: GenerationJobStatus; error?: string }): void {
  if (!patch.status || !isAnalyticsWarehouseEnabled(job.payerAddress)) return;
  const stage = WAREHOUSE_STAGE[patch.status];
  if (!stage) return;
  void recordWarehouseEvent({
    surface: "forge",
    stage,
    wallet: job.payerAddress ?? null,
    reason: patch.error ?? null,
    metadata: { jobId: job.id, txHash: job.txHash },
  }).catch(() => {});
}

/**
 * Creates a new generation job keyed by txHash.
 * If a job for txHash already exists, returns it without creating a duplicate.
 */
export async function createGenerationJob(
  input: CreateJobInput,
): Promise<GenerationJob> {
  const { job, created } = await mutateJobs((store) => {
    // Idempotent: if already tracked, return existing
    const existing = Object.values(store).find((j) => j.txHash === input.txHash);
    if (existing) return { job: existing, created: false };

    const now = Date.now();
    const job: GenerationJob = {
      id: randomUUID(),
      taskId: input.taskId,
      txHash: input.txHash,
      prompt: input.prompt,
      payerAddress: input.payerAddress,
      imageStyleMode: input.imageStyleMode,
      collectionId: input.collectionId,
      lang: input.lang,
      correlationId: input.correlationId,
      status: "pending",
      webhookDeliveries: 0,
      version: 0,
      createdAt: now,
      updatedAt: now,
    };
    store[job.id] = job;
    return { job, created: true };
  });

  if (created && isAnalyticsWarehouseEnabled(job.payerAddress)) {
    void recordWarehouseEvent({
      surface: "forge",
      stage: "forge_started",
      wallet: job.payerAddress ?? null,
      metadata: { jobId: job.id, txHash: job.txHash, taskId: job.taskId },
    }).catch(() => {});
  }
  return job;
}

/**
 * Returns the generation job for a given txHash, or null if not found.
 */
export async function getGenerationJobByTxHash(
  txHash: string,
): Promise<GenerationJob | null> {
  const store = pruneJobs(await readJobStore());
  return Object.values(store).find((j) => j.txHash === txHash) ?? null;
}

/**
 * Returns the generation job for a given NanoBanana taskId, or null.
 */
export async function getGenerationJobByTaskId(
  taskId: string,
): Promise<GenerationJob | null> {
  const store = pruneJobs(await readJobStore());
  return Object.values(store).find((j) => j.taskId === taskId) ?? null;
}

/**
 * Returns a job by its UUID id.
 */
export async function getGenerationJobById(
  id: string,
): Promise<GenerationJob | null> {
  const store = pruneJobs(await readJobStore());
  return store[id] ?? null;
}

/**
 * Atomically claims a pending job for processing (#732).
 *
 * Uses a version guard + lease so two concurrent workers cannot both
 * claim the same job:
 * - The job must be in `pending` status.
 * - The job must have no active lease (or the lease must have expired).
 * - The write bumps `version` and sets `leaseExpiresAt`.
 *
 * Returns the claimed job on success, or `null` if the job was not found,
 * is already claimed, or was modified by another writer since it was read.
 */
export async function claimGenerationJob(
  id: string,
  expectedVersion: number,
): Promise<GenerationJob | null> {
  return mutateJobs((store) => {
    const job = store[id];
    if (!job) return null;
    if (job.status !== "pending") return null;

    // Reject stale reads — another worker already claimed or updated this job.
    if (job.version !== expectedVersion) return null;

    // Reject if an active (non-expired) lease is held by another worker.
    if (job.leaseExpiresAt && job.leaseExpiresAt > Date.now()) return null;

    const claimed: GenerationJob = {
      ...job,
      status: "processing",
      version: job.version + 1,
      leaseExpiresAt: Date.now() + LEASE_TTL_MS,
      updatedAt: Date.now(),
    };
    store[id] = claimed;
    return claimed;
  });
}

/**
 * Reaps stale leases so a crashed worker's job re-enters the claimable pool (#732).
 * Returns the number of leases reclaimed.
 */
export async function reclaimStaleLeases(): Promise<number> {
  return mutateJobs((store) => {
    const now = Date.now();
    let reclaimed = 0;

    for (const [id, job] of Object.entries(store)) {
      if (
        job.status === "processing" &&
        job.leaseExpiresAt &&
        job.leaseExpiresAt < now
      ) {
        store[id] = {
          ...job,
          status: "pending",
          leaseExpiresAt: undefined,
          version: job.version + 1,
          updatedAt: now,
        };
        reclaimed++;
      }
    }
    return reclaimed;
  });
}

export type UpdateJobInput = Partial<
  Pick<
    GenerationJob,
    | "status"
    | "imageUrl"
    | "result"
    | "error"
    | "lastWebhookAt"
    | "webhookDeliveries"
    | "taskId"
  >
>;

/** Locked patch of the first job `find` matches; bumps `version`. */
async function patchJob(
  find: (store: JobStore) => GenerationJob | undefined,
  patch: UpdateJobInput,
): Promise<GenerationJob | null> {
  const updated = await mutateJobs((store) => {
    const job = find(store);
    if (!job) return null;
    const next: GenerationJob = { ...job, ...patch, version: job.version + 1, updatedAt: Date.now() };
    store[job.id] = next;
    return next;
  });
  if (updated) recordStatusChange(updated, patch);
  return updated;
}

/**
 * Applies a partial update to a job (found by UUID id). Returns the updated job.
 */
export async function updateGenerationJob(
  id: string,
  patch: UpdateJobInput,
): Promise<GenerationJob | null> {
  return patchJob((store) => store[id], patch);
}

/**
 * Applies a partial update finding the job by txHash.
 */
export async function updateGenerationJobByTxHash(
  txHash: string,
  patch: UpdateJobInput,
): Promise<GenerationJob | null> {
  return patchJob((store) => Object.values(store).find((j) => j.txHash === txHash), patch);
}

/**
 * Applies a partial update finding the job by NanoBanana taskId.
 */
export async function updateGenerationJobByTaskId(
  taskId: string,
  patch: UpdateJobInput,
): Promise<GenerationJob | null> {
  return patchJob((store) => Object.values(store).find((j) => j.taskId === taskId), patch);
}

/**
 * Lists all active generation jobs, sorted newest first.
 */
export async function listGenerationJobs(
  opts: { limit?: number } = {},
): Promise<GenerationJob[]> {
  const store = pruneJobs(await readJobStore());
  const items = Object.values(store).sort((a, b) => b.createdAt - a.createdAt);
  return typeof opts.limit === "number" ? items.slice(0, opts.limit) : items;
}

// ─── Exactly-once webhook continuation (spike 518 / phase-292) ───────────────

/** How long one continuation run (lore → IPFS → mint) may hold the job. */
export const CONTINUATION_LEASE_MS = 3 * 60_000;

const TERMINAL: readonly GenerationJobStatus[] = ["completed", "failed"];

export function isTerminalGenerationStatus(status: GenerationJobStatus): boolean {
  return TERMINAL.includes(status);
}

/** Counts one webhook delivery atomically (no lost increments). */
export async function recordGenerationWebhookDelivery(
  id: string,
  at: number = Date.now(),
): Promise<GenerationJob | null> {
  return mutateJobs((store) => {
    const job = store[id];
    if (!job) return null;
    const next: GenerationJob = {
      ...job,
      lastWebhookAt: at,
      webhookDeliveries: (job.webhookDeliveries ?? 0) + 1,
      version: job.version + 1,
      updatedAt: at,
    };
    store[id] = next;
    return next;
  });
}

export type ContinuationClaim =
  | { outcome: "claimed"; job: GenerationJob; token: string; resumed: boolean }
  | { outcome: "in_flight"; job: GenerationJob }
  | { outcome: "terminal"; job: GenerationJob }
  | { outcome: "no_image"; job: GenerationJob }
  | { outcome: "not_found" };

/**
 * Claims the right to run the post-webhook pipeline for a job. Exactly one
 * caller holds it at a time:
 * - a pending/processing job with an image becomes `webhook_received` and is claimed;
 * - a `webhook_received` job is claimed again only when the previous run's
 *   lease expired (serverless timeout), and that run is fenced out by the new token;
 * - a duplicate delivery while a run holds the lease gets `in_flight`;
 * - a completed or failed job is never reopened (`terminal`).
 */
export async function claimWebhookContinuation(
  id: string,
  opts: { imageUrl?: string; now?: number; leaseMs?: number } = {},
): Promise<ContinuationClaim> {
  const now = opts.now ?? Date.now();
  const leaseMs = opts.leaseMs ?? CONTINUATION_LEASE_MS;
  const claim = await mutateJobs<ContinuationClaim>((store) => {
    const job = store[id];
    if (!job) return { outcome: "not_found" };
    if (isTerminalGenerationStatus(job.status)) return { outcome: "terminal", job };
    if (job.continuationToken && (job.continuationLeaseExpiresAt ?? 0) > now) {
      return { outcome: "in_flight", job };
    }
    const imageUrl = job.imageUrl || opts.imageUrl;
    if (!imageUrl) return { outcome: "no_image", job };

    const token = randomUUID();
    const resumed = Boolean(job.continuationToken);
    const next: GenerationJob = {
      ...job,
      status: "webhook_received",
      // The first delivered image wins; a later delivery cannot swap it.
      imageUrl,
      continuationToken: token,
      continuationLeaseExpiresAt: now + leaseMs,
      continuationRuns: (job.continuationRuns ?? 0) + 1,
      version: job.version + 1,
      updatedAt: now,
    };
    store[id] = next;
    return { outcome: "claimed", job: next, token, resumed };
  });
  if (claim.outcome === "claimed" && !claim.resumed) recordStatusChange(claim.job, { status: "webhook_received" });
  return claim;
}

export type FencedWrite =
  | { outcome: "applied"; job: GenerationJob }
  | { outcome: "lease_lost"; job: GenerationJob | null }
  | { outcome: "terminal"; job: GenerationJob };

function fenced(
  store: JobStore,
  id: string,
  token: string,
): { job: GenerationJob } | FencedWrite {
  const job = store[id];
  if (!job) return { outcome: "lease_lost", job: null };
  if (isTerminalGenerationStatus(job.status)) return { outcome: "terminal", job };
  if (job.continuationToken !== token) return { outcome: "lease_lost", job };
  return { job };
}

/** Saves a step's result. Only the run holding `token` may write. */
export async function saveContinuationCheckpoint(
  id: string,
  token: string,
  checkpoint: GenerationCheckpoint,
  opts: { now?: number; leaseMs?: number } = {},
): Promise<FencedWrite> {
  const now = opts.now ?? Date.now();
  return mutateJobs<FencedWrite>((store) => {
    const check = fenced(store, id, token);
    if ("outcome" in check) return check;
    const next: GenerationJob = {
      ...check.job,
      checkpoint: { ...check.job.checkpoint, ...checkpoint },
      // Progress extends the lease, so a slow but live run is not taken over.
      continuationLeaseExpiresAt: now + (opts.leaseMs ?? CONTINUATION_LEASE_MS),
      version: check.job.version + 1,
      updatedAt: now,
    };
    store[id] = next;
    return { outcome: "applied", job: next };
  });
}

/**
 * Moves the job to its terminal state exactly once. Only the run holding
 * `token` may finish it, and a terminal job is never changed again.
 */
export async function finishWebhookContinuation(
  id: string,
  token: string,
  patch: { status: "completed"; result: NonNullable<GenerationJob["result"]> } | { status: "failed"; error: string },
): Promise<FencedWrite> {
  const out = await mutateJobs<FencedWrite>((store) => {
    const check = fenced(store, id, token);
    if ("outcome" in check) return check;
    const next: GenerationJob = {
      ...check.job,
      ...patch,
      continuationToken: undefined,
      continuationLeaseExpiresAt: undefined,
      version: check.job.version + 1,
      updatedAt: Date.now(),
    };
    store[id] = next;
    return { outcome: "applied", job: next };
  });
  if (out.outcome === "applied") recordStatusChange(out.job, patch);
  return out;
}

/**
 * Releases the lease without finishing, leaving the job open (an uncertain
 * mint). The job is no longer resumed automatically.
 */
export async function parkWebhookContinuation(
  id: string,
  token: string,
  error: string,
): Promise<FencedWrite> {
  return mutateJobs<FencedWrite>((store) => {
    const check = fenced(store, id, token);
    if ("outcome" in check) return check;
    const next: GenerationJob = {
      ...check.job,
      error,
      checkpoint: { ...check.job.checkpoint, mint: "uncertain" },
      continuationLeaseExpiresAt: Number.MAX_SAFE_INTEGER,
      version: check.job.version + 1,
      updatedAt: Date.now(),
    };
    store[id] = next;
    return { outcome: "applied", job: next };
  });
}

/**
 * Fails a job from a provider failure callback, unless it is already terminal
 * or a continuation is running for an image that was delivered: a late
 * failure callback must not overwrite a success.
 */
export async function failGenerationJobIfOpen(
  id: string,
  error: string,
): Promise<{ applied: boolean; job: GenerationJob | null }> {
  const out = await mutateJobs((store) => {
    const job = store[id];
    if (!job) return { applied: false, job: null };
    if (isTerminalGenerationStatus(job.status) || job.status === "webhook_received") {
      return { applied: false, job };
    }
    const next: GenerationJob = { ...job, status: "failed", error, version: job.version + 1, updatedAt: Date.now() };
    store[id] = next;
    return { applied: true, job: next };
  });
  if (out.applied && out.job) recordStatusChange(out.job, { status: "failed", error });
  return out;
}

// ─── Dead-Letter Queue ────────────────────────────────────────────────────────

export type AppendDlqInput = {
  jobId?: string;
  correlationId?: string;
  txHash?: string;
  taskId?: string;
  source: string;
  errorType: GenerationDlqEntry["errorType"];
  errorMessage: string;
  rawPayload?: unknown;
};

/**
 * Appends a failed callback or pipeline error to the dead-letter queue.
 * Never throws — caller can fire-and-forget.
 */
export async function appendGenerationDlq(
  input: AppendDlqInput,
): Promise<GenerationDlqEntry> {
  const entry: GenerationDlqEntry = {
    id: randomUUID(),
    jobId: input.jobId,
    correlationId: input.correlationId,
    txHash: input.txHash,
    taskId: input.taskId,
    source: input.source,
    receivedAt: Date.now(),
    errorType: input.errorType,
    errorMessage: String(input.errorMessage).slice(0, 2000),
    rawPayload: sanitizeDlqPayload(input.rawPayload),
  };
  try {
    await mutateDlq((store) => {
      store[entry.id] = entry;
    });
  } catch {
    // best-effort — do not propagate write errors to callers
  }
  return entry;
}

/**
 * Returns all DLQ entries sorted newest first.
 */
export async function listGenerationDlq(
  opts: { limit?: number } = {},
): Promise<GenerationDlqEntry[]> {
  const store = pruneDlq(await readDlqStore());
  const items = Object.values(store).sort(
    (a, b) => b.receivedAt - a.receivedAt,
  );
  return typeof opts.limit === "number" ? items.slice(0, opts.limit) : items;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

const SECRET_KEY_RE =
  /(secret|seed|priv|passphrase|password|token|jwt|mnemonic|api[_-]?key)/i;

function sanitizeDlqPayload(value: unknown, depth = 0): unknown {
  if (depth > 5) return "[truncated]";
  if (Array.isArray(value))
    return value.slice(0, 20).map((v) => sanitizeDlqPayload(v, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY_RE.test(k)
        ? "[redacted]"
        : sanitizeDlqPayload(v, depth + 1);
    }
    return out;
  }
  if (typeof value === "string" && value.length > 1024)
    return `${value.slice(0, 1024)}…[truncated]`;
  return value;
}

/** Test helper */
export async function _resetGenerationJobStore(): Promise<void> {
  await mutateJobs((store) => {
    for (const key of Object.keys(store)) delete store[key];
  });
  await mutateDlq((store) => {
    for (const key of Object.keys(store)) delete store[key];
  });
}
