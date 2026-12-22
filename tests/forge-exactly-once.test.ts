/**
 * Spike 518 / issue #383 — async forge completes exactly once.
 *
 * Duplicate and replayed webhook deliveries, a run killed by a serverless
 * timeout, and a late failure callback must never cause a second pin or mint,
 * a lost job, or an overwritten terminal state.
 *
 * Run: npx vitest run tests/forge-exactly-once.test.ts
 */
import { beforeEach, describe, expect, it, vi } from "vitest"

import {
  _resetGenerationJobStore,
  appendGenerationDlq,
  claimWebhookContinuation,
  createGenerationJob,
  failGenerationJobIfOpen,
  getGenerationJobById,
  listGenerationDlq,
  recordGenerationWebhookDelivery,
  saveContinuationCheckpoint,
  type GenerationJob,
} from "@/lib/generation-job-store"
import {
  isContinuationStalled,
  runForgeContinuation,
  type ForgeContinuationSteps,
} from "@/lib/forge-webhook-completion"

const IMAGE = "https://cdn.nanobanana.test/image.png"
// Test clock anchored to now: the store prunes jobs whose updatedAt is a day old.
const T0 = Date.now()

function countingSteps(overrides: Partial<ForgeContinuationSteps> = {}) {
  const calls = { lore: 0, publish: 0, mint: 0 }
  const steps: ForgeContinuationSteps = {
    generateLore: async () => {
      calls.lore += 1
      return "lore text"
    },
    publish: async () => {
      calls.publish += 1
      return { metadataUri: "ipfs://meta", cid: "bafy-meta" }
    },
    mint: async () => {
      calls.mint += 1
      return { txHash: `mint-${calls.mint}` }
    },
    ...overrides,
  }
  return { steps, calls }
}

async function newJob(): Promise<GenerationJob> {
  return createGenerationJob({ taskId: "task-1", txHash: "settle-tx-1", prompt: "a comet", correlationId: "corr-518" })
}

beforeEach(async () => {
  await _resetGenerationJobStore()
})

describe("exactly-once continuation (spike 518)", () => {
  it("runs lore, pin and mint once for ten concurrent duplicate deliveries", async () => {
    const job = await newJob()
    const { steps, calls } = countingSteps()

    const results = await Promise.all(
      Array.from({ length: 10 }, () => runForgeContinuation(job.id, steps, { imageUrl: IMAGE })),
    )

    expect(results.filter((r) => r.outcome === "completed")).toHaveLength(1)
    expect(results.filter((r) => r.outcome === "skipped")).toHaveLength(9)
    expect(calls).toEqual({ lore: 1, publish: 1, mint: 1 })

    const stored = await getGenerationJobById(job.id)
    expect(stored?.status).toBe("completed")
    expect(stored?.result).toMatchObject({ lore: "lore text", metadataUri: "ipfs://meta", cid: "bafy-meta" })
    expect(stored?.checkpoint).toMatchObject({ mint: "done", mintTxHash: "mint-1" })
    expect(stored?.continuationToken).toBeUndefined()
  })

  it("a delivery after completion is ignored and never reopens the job", async () => {
    const job = await newJob()
    const { steps, calls } = countingSteps()
    await runForgeContinuation(job.id, steps, { imageUrl: IMAGE })

    const replay = await runForgeContinuation(job.id, steps, { imageUrl: "https://evil.test/other.png" })
    expect(replay).toEqual({ outcome: "skipped", reason: "terminal" })
    expect(calls.mint).toBe(1)
    expect((await getGenerationJobById(job.id))?.imageUrl).toBe(IMAGE)
  })

  it("resumes after a serverless timeout at the first missing step", async () => {
    const job = await newJob()
    // The first run claimed the job and saved lore + IPFS, then was killed.
    const first = await claimWebhookContinuation(job.id, { imageUrl: IMAGE, now: T0 + 1_000, leaseMs: 100 })
    expect(first.outcome).toBe("claimed")
    if (first.outcome !== "claimed") return
    await saveContinuationCheckpoint(job.id, first.token, { lore: "saved lore" }, { now: T0 + 1_010, leaseMs: 100 })
    await saveContinuationCheckpoint(job.id, first.token, { metadataUri: "ipfs://saved", cid: "bafy-saved" }, { now: T0 + 1_020, leaseMs: 100 })

    const stalled = (await getGenerationJobById(job.id))!
    expect(isContinuationStalled(stalled, T0 + 5_000)).toBe(true)
    expect(isContinuationStalled(stalled, T0 + 1_050)).toBe(false)

    const { steps, calls } = countingSteps()
    const resumed = await runForgeContinuation(job.id, steps, { now: T0 + 5_000 })
    expect(resumed).toMatchObject({ outcome: "completed", resumed: true })
    expect(calls).toEqual({ lore: 0, publish: 0, mint: 1 })
    expect((await getGenerationJobById(job.id))?.result).toMatchObject({ lore: "saved lore", metadataUri: "ipfs://saved" })

    // The killed run wakes up: its token no longer writes.
    const stale = await saveContinuationCheckpoint(job.id, first.token, { lore: "late" })
    expect(stale.outcome).toBe("terminal")
  })

  it("a run whose lease was taken over is fenced out", async () => {
    const job = await newJob()
    const first = await claimWebhookContinuation(job.id, { imageUrl: IMAGE, now: T0 + 1_000, leaseMs: 100 })
    const second = await claimWebhookContinuation(job.id, { now: T0 + 2_000, leaseMs: 60_000 })
    expect(first.outcome).toBe("claimed")
    expect(second).toMatchObject({ outcome: "claimed", resumed: true })
    if (first.outcome !== "claimed") return
    const write = await saveContinuationCheckpoint(job.id, first.token, { lore: "stale" })
    expect(write.outcome).toBe("lease_lost")
    // While the second run holds a live lease, a third caller waits.
    expect((await claimWebhookContinuation(job.id, { now: T0 + 3_000 })).outcome).toBe("in_flight")
  })

  it("never mints twice when a run died after sending the mint", async () => {
    const job = await newJob()
    const first = await claimWebhookContinuation(job.id, { imageUrl: IMAGE, now: T0 + 1_000, leaseMs: 100 })
    if (first.outcome !== "claimed") throw new Error("claim failed")
    await saveContinuationCheckpoint(job.id, first.token, { lore: "l", metadataUri: "ipfs://m", mint: "started" }, { now: T0 + 1_010, leaseMs: 100 })

    const { steps, calls } = countingSteps()
    const resumed = await runForgeContinuation(job.id, steps, { now: T0 + 9_000 })
    expect(resumed.outcome).toBe("mint_uncertain")
    expect(calls.mint).toBe(0)

    const stored = (await getGenerationJobById(job.id))!
    expect(stored.status).toBe("webhook_received") // uncertain stays pending
    expect(stored.checkpoint?.mint).toBe("uncertain")
    expect(isContinuationStalled(stored, Number.MAX_SAFE_INTEGER - 1)).toBe(false)

    const dlq = await listGenerationDlq()
    expect(dlq[0]).toMatchObject({ errorType: "mint_uncertain", jobId: job.id, correlationId: "corr-518" })

    // Polls and duplicate deliveries do not retry it.
    const again = await runForgeContinuation(job.id, steps, { now: T0 + 10_000 })
    expect(again.outcome).toBe("skipped")
    expect(calls.mint).toBe(0)
  })

  it("a mint that throws leaves the job open as uncertain, not failed", async () => {
    const job = await newJob()
    const { steps } = countingSteps({
      mint: async () => {
        throw new Error("rpc timeout after submit")
      },
    })
    const result = await runForgeContinuation(job.id, steps, { imageUrl: IMAGE })
    expect(result.outcome).toBe("mint_uncertain")
    expect((await getGenerationJobById(job.id))?.status).toBe("webhook_received")
  })

  it("a failure before the mint fails the job once and dead-letters it with the correlation id", async () => {
    const job = await newJob()
    const { steps, calls } = countingSteps({
      publish: async () => {
        throw new Error("pinata down")
      },
    })
    const result = await runForgeContinuation(job.id, steps, { imageUrl: IMAGE })
    expect(result).toMatchObject({ outcome: "failed", error: "pinata down" })
    expect(calls.mint).toBe(0)
    expect((await getGenerationJobById(job.id))?.status).toBe("failed")
    expect((await listGenerationDlq())[0]).toMatchObject({ errorType: "pipeline_failed", correlationId: "corr-518" })
  })
})

describe("failure callbacks and delivery counting (spike 518)", () => {
  it("a late failure callback does not overwrite a delivered image or a completed job", async () => {
    const job = await newJob()
    await claimWebhookContinuation(job.id, { imageUrl: IMAGE })
    expect((await failGenerationJobIfOpen(job.id, "provider says failed")).applied).toBe(false)

    const { steps } = countingSteps()
    await runForgeContinuation(job.id, steps, { now: Date.now() + 10 * 60_000 })
    expect((await failGenerationJobIfOpen(job.id, "late")).applied).toBe(false)
    expect((await getGenerationJobById(job.id))?.status).toBe("completed")
  })

  it("a failure callback fails a job that never got an image", async () => {
    const job = await newJob()
    const out = await failGenerationJobIfOpen(job.id, "nsfw filter")
    expect(out.applied).toBe(true)
    expect(out.job?.status).toBe("failed")
    // and a success delivery afterwards cannot revive it
    const { steps, calls } = countingSteps()
    expect(await runForgeContinuation(job.id, steps, { imageUrl: IMAGE })).toEqual({ outcome: "skipped", reason: "terminal" })
    expect(calls.lore).toBe(0)
  })

  it("counts every concurrent delivery (no lost increments)", async () => {
    const job = await newJob()
    await Promise.all(Array.from({ length: 25 }, () => recordGenerationWebhookDelivery(job.id)))
    expect((await getGenerationJobById(job.id))?.webhookDeliveries).toBe(25)
  })

  it("bumps version on every write", async () => {
    const job = await newJob()
    await recordGenerationWebhookDelivery(job.id)
    await claimWebhookContinuation(job.id, { imageUrl: IMAGE })
    expect((await getGenerationJobById(job.id))?.version).toBe(2)
  })

  it("keeps every concurrent DLQ entry", async () => {
    await Promise.all(
      Array.from({ length: 30 }, (_, i) =>
        appendGenerationDlq({ source: "test", errorType: "unknown", errorMessage: `e${i}` }),
      ),
    )
    expect(await listGenerationDlq()).toHaveLength(30)
  })
})

describe("webhook route with phase-292 (spike 518)", () => {
  it("starts one pipeline for duplicate signed deliveries and ignores a later failure", async () => {
    vi.resetModules()
    process.env.FEATURE_PHASE_292 = "1"
    process.env.NANOBANANA_WEBHOOK_SECRET = "whsec-test"
    const calls = { lore: 0, publish: 0, mint: 0 }
    vi.doMock("@/lib/forge/webhook-continuation-steps", () => ({
      forgeWebhookContinuationSteps: {
        generateLore: async () => {
          calls.lore += 1
          return "lore"
        },
        publish: async () => {
          calls.publish += 1
          return { metadataUri: "ipfs://m", cid: "c" }
        },
        mint: async () => {
          calls.mint += 1
          return { txHash: null }
        },
      },
    }))
    try {
      const { createHmac } = await import("node:crypto")
      const store = await import("@/lib/generation-job-store")
      const { POST } = await import("@/app/api/webhooks/nanobanana/route")
      await store._resetGenerationJobStore()
      const job = await store.createGenerationJob({ taskId: "task-route", txHash: "tx-route", prompt: "p" })

      const deliver = async (body: object) => {
        const raw = JSON.stringify(body)
        const sig = createHmac("sha256", "whsec-test").update(raw).digest("hex")
        const { NextRequest } = await import("next/server")
        return POST(new NextRequest("http://localhost/api/webhooks/nanobanana", {
          method: "POST",
          body: raw,
          headers: { "x-nanobanana-signature": sig, "content-type": "application/json" },
        }))
      }

      const success = { taskId: "task-route", successFlag: 1, response: { resultImageUrl: IMAGE } }
      const responses = await Promise.all([deliver(success), deliver(success), deliver(success)])
      expect(responses.every((r) => r.status === 200)).toBe(true)
      await vi.waitFor(async () => {
        expect((await store.getGenerationJobById(job.id))?.status).toBe("completed")
      })
      expect(calls).toEqual({ lore: 1, publish: 1, mint: 1 })

      await deliver({ taskId: "task-route", successFlag: 2, errorMessage: "late failure" })
      const stored = await store.getGenerationJobById(job.id)
      expect(stored?.status).toBe("completed")
      expect(stored?.webhookDeliveries).toBe(4)
    } finally {
      delete process.env.FEATURE_PHASE_292
      delete process.env.NANOBANANA_WEBHOOK_SECRET
      vi.doUnmock("@/lib/forge/webhook-continuation-steps")
    }
  })
})
