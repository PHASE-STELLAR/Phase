/**
 * Exactly-once completion of async forge jobs (spike 518 / phase-292).
 *
 * The NanoBanana webhook delivers the image; lore → IPFS → mint then run after
 * the response has been sent. Without coordination, a retried or replayed
 * delivery started the pipeline again (a second pin and a second mint), and a
 * run killed by a serverless timeout left the job in `webhook_received`
 * forever.
 *
 * Here one run at a time holds the job through a lease and a fencing token
 * (`claimWebhookContinuation`). Each step saves its result before the next
 * starts, so a run that resumes after a timeout picks up at the first missing
 * step. The mint is bracketed: `started` before it is sent and `done` after it
 * returns. A resumed run that finds `started` cannot know whether the mint
 * landed, so it never mints again; the job stays open, marked `uncertain`, and
 * is dead-lettered for reconciliation ("uncertain stays pending").
 */

import {
  appendGenerationDlq,
  claimWebhookContinuation,
  finishWebhookContinuation,
  parkWebhookContinuation,
  saveContinuationCheckpoint,
  type ContinuationClaim,
  type GenerationJob,
} from "@/lib/generation-job-store"
import { incSecurityCounter } from "@/lib/security-counters"

const SKIP_REASON = {
  in_flight: "duplicate_delivery",
  terminal: "terminal_job",
  lease_lost: "lease_lost",
  no_image: "no_image",
  not_found: "job_missing",
} as const

function skipped(reason: keyof typeof SKIP_REASON): ForgeContinuationResult {
  incSecurityCounter("forge_continuation_skipped", 1, SKIP_REASON[reason])
  return { outcome: "skipped", reason }
}

export type ForgeContinuationSteps = {
  generateLore(job: GenerationJob, imageUrl: string): Promise<string>
  publish(job: GenerationJob, imageUrl: string, lore: string): Promise<{ metadataUri: string; cid?: string | null }>
  mint(job: GenerationJob, metadataUri: string): Promise<{ txHash: string | null }>
}

export type ForgeContinuationResult =
  | { outcome: "completed"; job: GenerationJob; resumed: boolean }
  | { outcome: "failed"; job: GenerationJob | null; error: string }
  | { outcome: "mint_uncertain"; job: GenerationJob }
  | { outcome: "skipped"; reason: Exclude<ContinuationClaim["outcome"], "claimed"> | "lease_lost" | "terminal" }

class LeaseLost extends Error {
  constructor(readonly reason: "lease_lost" | "terminal") {
    super(reason)
  }
}

/**
 * Claims the job and runs whatever steps are still missing. Safe to call from
 * every webhook delivery and every poll: only one caller runs at a time and a
 * finished job is never touched.
 */
export async function runForgeContinuation(
  jobId: string,
  steps: ForgeContinuationSteps,
  opts: { imageUrl?: string; now?: number; leaseMs?: number } = {},
): Promise<ForgeContinuationResult> {
  const claim = await claimWebhookContinuation(jobId, opts)
  if (claim.outcome !== "claimed") return skipped(claim.outcome)

  const { token, resumed } = claim
  if (resumed) incSecurityCounter("forge_continuation_resumed")
  let job = claim.job
  const imageUrl = job.imageUrl as string

  const save = async (checkpoint: NonNullable<GenerationJob["checkpoint"]>) => {
    const write = await saveContinuationCheckpoint(jobId, token, checkpoint, { leaseMs: opts.leaseMs })
    if (write.outcome !== "applied") throw new LeaseLost(write.outcome)
    job = write.job
  }

  try {
    if (job.checkpoint?.mint === "started" || job.checkpoint?.mint === "uncertain") {
      const parked = await parkWebhookContinuation(jobId, token, "Mint outcome unknown after an interrupted run; not minting again")
      if (parked.outcome !== "applied") throw new LeaseLost(parked.outcome)
      await appendGenerationDlq({
        jobId,
        txHash: job.txHash,
        taskId: job.taskId,
        correlationId: job.correlationId,
        source: "forge_continuation_resume",
        errorType: "mint_uncertain",
        errorMessage: "A previous run started the mint and did not record its outcome",
      })
      incSecurityCounter("forge_continuation_mint_uncertain")
      return { outcome: "mint_uncertain", job: parked.job }
    }

    let lore = job.checkpoint?.lore
    if (lore === undefined) {
      lore = await steps.generateLore(job, imageUrl)
      await save({ lore })
    }

    let metadataUri = job.checkpoint?.metadataUri
    let cid = job.checkpoint?.cid ?? null
    if (metadataUri === undefined) {
      const published = await steps.publish(job, imageUrl, lore)
      metadataUri = published.metadataUri
      cid = published.cid ?? null
      await save({ metadataUri, cid })
    }

    if (job.checkpoint?.mint !== "done") {
      await save({ mint: "started" })
      const minted = await steps.mint(job, metadataUri)
      await save({ mint: "done", mintTxHash: minted.txHash })
    }

    const finished = await finishWebhookContinuation(jobId, token, {
      status: "completed",
      result: {
        imageUrl,
        image_url: imageUrl,
        lore,
        metadataStandard: "SEP-41/50",
        image_source: "nanobanana_api",
        metadataUri,
        cid,
      },
    })
    if (finished.outcome !== "applied") throw new LeaseLost(finished.outcome)
    incSecurityCounter("forge_continuation_completed")
    return { outcome: "completed", job: finished.job, resumed }
  } catch (err) {
    if (err instanceof LeaseLost) return skipped(err.reason)
    const error = err instanceof Error ? err.message : String(err)
    // A failure after the mint was sent is uncertain, not failed.
    if (job.checkpoint?.mint === "started") {
      const parked = await parkWebhookContinuation(jobId, token, error)
      await appendGenerationDlq({
        jobId,
        txHash: job.txHash,
        taskId: job.taskId,
        correlationId: job.correlationId,
        source: "forge_continuation_mint",
        errorType: "mint_uncertain",
        errorMessage: error,
      })
      if (parked.outcome === "applied") {
        incSecurityCounter("forge_continuation_mint_uncertain")
        return { outcome: "mint_uncertain", job: parked.job }
      }
      return skipped(parked.outcome)
    }
    const failed = await finishWebhookContinuation(jobId, token, { status: "failed", error })
    await appendGenerationDlq({
      jobId,
      txHash: job.txHash,
      taskId: job.taskId,
      correlationId: job.correlationId,
      source: "forge_continuation",
      errorType: "pipeline_failed",
      errorMessage: error,
    })
    return { outcome: "failed", job: failed.outcome === "applied" ? failed.job : failed.job, error }
  }
}

/** A job whose continuation run stopped without finishing (lease expired). */
export function isContinuationStalled(job: GenerationJob, now: number = Date.now()): boolean {
  return (
    job.status === "webhook_received" &&
    Boolean(job.continuationToken) &&
    job.checkpoint?.mint !== "uncertain" &&
    (job.continuationLeaseExpiresAt ?? 0) <= now
  )
}
