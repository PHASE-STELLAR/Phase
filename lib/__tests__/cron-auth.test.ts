import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>()
  return { ...actual, timingSafeEqual: vi.fn(actual.timingSafeEqual) }
})

import { timingSafeEqual } from "node:crypto"
import { RESTORE_MARKER_NAME } from "@/lib/backup-snapshot"
import {
  authorizeCronRequest,
  cronSecretMatches,
  guardCronExecution,
  isCronRequestAuthorized,
} from "@/lib/ops/cron-auth"
import { GET as costBudgetsCron } from "@/app/api/cron/cost-budgets/route"

const SECRET = "cron-secret-0123456789abcdef"
const ENV_KEYS = [
  "CRON_SECRET",
  "VERCEL_ENV",
  "PHASE_PREVIEW_CRON_ENABLED",
  "FEATURE_PHASE_171",
  "FEATURE_PHASE_173",
  "PHASE_SERVER_DATA_DIR",
] as const

function cronRequest(headers: Record<string, string> = {}): Request {
  return new Request("https://phase.test/api/cron/x", { headers })
}

let saved: Record<string, string | undefined>
let dataDir: string

beforeEach(async () => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  dataDir = await mkdtemp(path.join(os.tmpdir(), "phase-cron-auth-"))
  process.env.PHASE_SERVER_DATA_DIR = dataDir
  process.env.CRON_SECRET = SECRET
  delete process.env.VERCEL_ENV
  delete process.env.PHASE_PREVIEW_CRON_ENABLED
  delete process.env.FEATURE_PHASE_171
  delete process.env.FEATURE_PHASE_173
  vi.mocked(timingSafeEqual).mockClear()
})

afterEach(async () => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
  await rm(dataDir, { recursive: true, force: true })
})

describe("cronSecretMatches", () => {
  it("accepts the exact secret", () => {
    expect(cronSecretMatches(SECRET, SECRET)).toBe(true)
  })

  it("rejects mismatched secrets through timingSafeEqual on fixed-length digests", () => {
    for (const candidate of ["", "x", SECRET.slice(0, -1), `${SECRET}!`, SECRET.toUpperCase()]) {
      vi.mocked(timingSafeEqual).mockClear()
      expect(cronSecretMatches(candidate, SECRET)).toBe(false)
      expect(timingSafeEqual).toHaveBeenCalledTimes(1)
      const [a, b] = vi.mocked(timingSafeEqual).mock.calls[0]!
      expect((a as Buffer).length).toBe(32)
      expect((b as Buffer).length).toBe(32)
    }
  })
})

describe("authorizeCronRequest", () => {
  it("accepts a matching bearer secret and rejects a wrong one with 401", async () => {
    expect(authorizeCronRequest(cronRequest({ authorization: `Bearer ${SECRET}` }))).toBeNull()

    const denied = authorizeCronRequest(cronRequest({ authorization: "Bearer wrong" }))
    expect(denied?.status).toBe(401)
    expect(await denied?.json()).toEqual({ error: "Unauthorized - valid cron secret required" })
    expect(timingSafeEqual).toHaveBeenCalled()
  })

  it("rejects missing or non-bearer authorization", () => {
    expect(isCronRequestAuthorized(cronRequest())).toBe(false)
    expect(isCronRequestAuthorized(cronRequest({ authorization: SECRET }))).toBe(false)
  })

  it("fails closed when CRON_SECRET is unset outside development", () => {
    delete process.env.CRON_SECRET
    expect(isCronRequestAuthorized(cronRequest({ authorization: "Bearer " }))).toBe(false)
    expect(isCronRequestAuthorized(cronRequest(), { NODE_ENV: "development" })).toBe(true)
  })

  it("trusts x-vercel-cron outside isolated previews", () => {
    expect(isCronRequestAuthorized(cronRequest({ "x-vercel-cron": "1" }))).toBe(true)
  })

  it("rejects x-vercel-cron on an untrusted preview but still accepts the bearer secret", () => {
    process.env.FEATURE_PHASE_173 = "1"
    process.env.VERCEL_ENV = "preview"
    expect(authorizeCronRequest(cronRequest({ "x-vercel-cron": "1" }))?.status).toBe(401)
    expect(
      authorizeCronRequest(cronRequest({ "x-vercel-cron": "1", authorization: `Bearer ${SECRET}` })),
    ).toBeNull()
  })
})

describe("guardCronExecution", () => {
  it("lets a normal run through", async () => {
    expect(await guardCronExecution()).toBeNull()
  })

  it("skips scheduled jobs in an isolated preview", async () => {
    process.env.FEATURE_PHASE_173 = "1"
    process.env.VERCEL_ENV = "preview"
    const res = await guardCronExecution()
    expect(res?.status).toBe(200)
    expect(await res?.json()).toEqual({ ok: true, skipped: "preview_cron_disabled" })
  })

  it("returns 503 with Retry-After while a restore is in progress", async () => {
    process.env.FEATURE_PHASE_171 = "1"
    await writeFile(path.join(dataDir, RESTORE_MARKER_NAME), "restoring")
    const res = await guardCronExecution()
    expect(res?.status).toBe(503)
    expect(res?.headers.get("Retry-After")).toBe("60")
  })
})

describe("/api/cron/cost-budgets", () => {
  it("no longer trusts a spoofed x-vercel-cron header on a preview", async () => {
    process.env.FEATURE_PHASE_173 = "1"
    process.env.VERCEL_ENV = "preview"
    const res = await costBudgetsCron(cronRequest({ "x-vercel-cron": "1" }) as never)
    expect(res.status).toBe(401)
  })

  it("honours the restore fence", async () => {
    process.env.FEATURE_PHASE_171 = "1"
    await writeFile(path.join(dataDir, RESTORE_MARKER_NAME), "restoring")
    const res = await costBudgetsCron(cronRequest({ authorization: `Bearer ${SECRET}` }) as never)
    expect(res.status).toBe(503)
  })
})
