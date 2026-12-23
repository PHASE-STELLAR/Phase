import { createHash } from "node:crypto"
import { promises as fs } from "node:fs"
import path from "node:path"
import type { X402RejectReason } from "@/lib/x402-protocol"

const MAX_SERIALIZED = 4096
const MAX_DEPTH = 6
const MAX_ARRAY = 100
const MAX_RECORDS = 500
const STORE_PATH = process.env.X402_QUARANTINE_STORE_PATH || path.join(process.cwd(), ".data", "x402-dead-letters.json")
const LOCK_PATH = `${STORE_PATH}.lock`
const SENSITIVE_KEY = /(secret|private|signature|authorization|credential|password|seed|wallet|address|payer|token|payment.?header|raw.?payload)/i

export type X402QuarantineRecord = {
  fingerprint: string
  reason: X402RejectReason
  recordedAt: string
}

function redact(value: unknown, depth: number): unknown {
  if (depth > MAX_DEPTH) return "[depth-limit]"
  if (value === null || typeof value === "boolean" || typeof value === "number") return value
  if (typeof value === "string") return value.slice(0, 256)
  if (Array.isArray(value)) return value.slice(0, MAX_ARRAY).map((item) => redact(item, depth + 1))
  if (typeof value !== "object") return `[${typeof value}]`
  const out: Record<string, unknown> = Object.create(null) as Record<string, unknown>
  for (const key of Object.keys(value as Record<string, unknown>).sort().slice(0, MAX_ARRAY)) {
    out[key.slice(0, 80)] = SENSITIVE_KEY.test(key) ? "[redacted]" : redact((value as Record<string, unknown>)[key], depth + 1)
  }
  return out
}

function boundedRedactedJson(payload: unknown): string {
  let encoded = JSON.stringify(redact(payload, 0))
  if (encoded.length > MAX_SERIALIZED) encoded = `${encoded.slice(0, MAX_SERIALIZED - 16)}[truncated]`
  return encoded
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function withFileLock<T>(fn: () => Promise<T>): Promise<T> {
  const started = Date.now()
  await fs.mkdir(path.dirname(STORE_PATH), { recursive: true })
  while (true) {
    try {
      const handle = await fs.open(LOCK_PATH, "wx")
      await handle.close()
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      if (Date.now() - started >= 5000) throw new Error("x402 quarantine lock timeout")
      await wait(20)
    }
  }
  try {
    return await fn()
  } finally {
    await fs.unlink(LOCK_PATH).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
    })
  }
}

export async function quarantineX402Attempt(reason: X402RejectReason, payload: unknown): Promise<X402QuarantineRecord> {
  const redacted = boundedRedactedJson(payload)
  const record: X402QuarantineRecord = {
    fingerprint: createHash("sha256").update(redacted, "utf8").digest("hex"),
    reason,
    recordedAt: new Date().toISOString(),
  }
  await withFileLock(async () => {
    let records: X402QuarantineRecord[] = []
    try {
      const parsed: unknown = JSON.parse(await fs.readFile(STORE_PATH, "utf8"))
      if (Array.isArray(parsed)) records = parsed.filter((row): row is X402QuarantineRecord => Boolean(row && typeof row === "object" && typeof (row as X402QuarantineRecord).fingerprint === "string"))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    if (!records.some((entry) => entry.fingerprint === record.fingerprint && entry.reason === reason)) {
      records.push(record)
      records = records.slice(-MAX_RECORDS)
    }
    const temporary = `${STORE_PATH}.tmp-${process.pid}-${Date.now()}`
    await fs.writeFile(temporary, JSON.stringify(records), { mode: 0o600 })
    await fs.rename(temporary, STORE_PATH)
  })
  return record
}
