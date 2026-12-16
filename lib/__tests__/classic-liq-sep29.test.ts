import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Account, Keypair, MuxedAccount, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk"

const submitted = vi.hoisted(() => ({ txs: [] as Transaction[] }))

vi.mock("@/lib/compliance", () => ({ complianceGate: async () => null }))
vi.mock("@/lib/stellar", () => ({
  ensureTrustlineBeforeClassicPayment: vi.fn(async () => ({ ok: true })),
  logHorizonSubmitError: vi.fn(),
  resolvePhaserLiqClassicAsset: vi.fn(),
}))
vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stellar/stellar-sdk")>()
  class FakeServer {
    async loadAccount(id: string) {
      return new actual.Account(id, "100")
    }
    async submitTransaction(tx: Transaction) {
      submitted.txs.push(tx)
      return { hash: "a".repeat(64) }
    }
  }
  return { ...actual, Horizon: { ...actual.Horizon, Server: FakeServer } }
})

import {
  assertSep29MemoSatisfied,
  horizonAccountRequiresMemo,
  parseClassicPaymentMemo,
  readClassicWalletStatus,
  resolveClassicPaymentDestination,
  SEP29_MEMO_REQUIRED_DATA_KEY,
  SEP29_MEMO_REQUIRED_VALUE,
} from "@/lib/classic-liq"
import { ensureTrustlineBeforeClassicPayment } from "@/lib/stellar"
import { ClassicDestinationError, DESTINATION_ERROR_CODES, describeAnyPhaseError } from "@/lib/phase-error-taxonomy"
import { pickCopy } from "@/lib/phase-copy"
import { POST } from "@/app/api/classic-liq/route"

const issuer = Keypair.random()
const G = Keypair.random().publicKey()
const MUXED_ID = "1234567890123456789"
const M = new MuxedAccount(new Account(G, "0"), MUXED_ID).accountId()
const ASSET = { code: "PHASELQ", issuer: issuer.publicKey() }

function horizonAccount(memoRequired: boolean) {
  return {
    sequence: "1",
    balances: [
      { asset_type: "native", balance: "100.0000000" },
      { asset_type: "credit_alphanum12", asset_code: ASSET.code, asset_issuer: ASSET.issuer, balance: "0.0000000" },
    ],
    data: memoRequired ? { [SEP29_MEMO_REQUIRED_DATA_KEY]: SEP29_MEMO_REQUIRED_VALUE } : {},
  }
}

function stubHorizon(memoRequired: boolean) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(horizonAccount(memoRequired)), { status: 200 }))
  vi.stubGlobal("fetch", fetchMock)
  return fetchMock
}

function post(body: Record<string, unknown>) {
  return POST(
    new Request("https://phase.test/api/classic-liq", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }) as never,
  )
}

let dataDir: string

beforeEach(() => {
  dataDir = mkdtempSync(path.join(os.tmpdir(), "phase-sep29-"))
  vi.stubEnv("PHASE_SERVER_DATA_DIR", dataDir)
  submitted.txs.length = 0
  vi.mocked(ensureTrustlineBeforeClassicPayment).mockClear()
  vi.stubEnv("CLASSIC_LIQ_ASSET_CODE", ASSET.code)
  vi.stubEnv("CLASSIC_LIQ_ISSUER_SECRET", issuer.secret())
  vi.stubEnv("CLASSIC_LIQ_BOOTSTRAP_AMOUNT", "10.0000000")
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  rmSync(dataDir, { recursive: true, force: true })
})

describe("SEP-0029 helpers", () => {
  it("detects config.memo_required = MQ==", () => {
    expect(horizonAccountRequiresMemo({ data: { "config.memo_required": "MQ==" } })).toBe(true)
    expect(horizonAccountRequiresMemo({ data: { "config.memo_required": "MA==" } })).toBe(false)
    expect(horizonAccountRequiresMemo({})).toBe(false)
  })

  it("parses text and id memos and rejects invalid ones with MEMO_INVALID", () => {
    expect(parseClassicPaymentMemo(undefined)).toBeNull()
    expect(parseClassicPaymentMemo("  ")).toBeNull()
    expect(parseClassicPaymentMemo("deposit-42")).toEqual({ type: "text", value: "deposit-42" })
    expect(parseClassicPaymentMemo("00042", "id")).toEqual({ type: "id", value: "42" })
    for (const [memo, type] of [["x".repeat(29), "text"], ["18446744073709551616", "id"], ["abc", "id"], ["ok", "hash"], [7, "text"]] as const) {
      expect(() => parseClassicPaymentMemo(memo, type)).toThrowError(ClassicDestinationError)
    }
  })

  it("requires a memo or a muxed id for memo_required destinations", () => {
    const g = resolveClassicPaymentDestination(G)
    const m = resolveClassicPaymentDestination(M)
    expect(() => assertSep29MemoSatisfied(g, true, null)).toThrowError(
      expect.objectContaining({ code: "MEMO_REQUIRED" }),
    )
    expect(() => assertSep29MemoSatisfied(g, true, { type: "text", value: "1" })).not.toThrow()
    expect(() => assertSep29MemoSatisfied(m, true, null)).not.toThrow()
    expect(() => assertSep29MemoSatisfied(g, false, null)).not.toThrow()
  })

  it("maps MEMO_REQUIRED into the typed taxonomy and localized copy", () => {
    const d = describeAnyPhaseError(DESTINATION_ERROR_CODES.MEMO_REQUIRED)
    expect(d).toMatchObject({ discriminant: "DestinationMemoRequired", retryable: false })
    expect(pickCopy("en").classicDestination.MEMO_REQUIRED).toContain("MEMO_REQUIRED")
    expect(pickCopy("es").classicDestination.MEMO_REQUIRED).toContain("MEMO_REQUERIDO")
  })

  it("reads wallet status for a muxed address through its base account", async () => {
    const fetchMock = stubHorizon(true)
    const status = await readClassicWalletStatus(M, ASSET)
    expect(status).toMatchObject({ accountExists: true, hasTrustline: true, memoRequired: true })
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toContain(`/accounts/${G}`)
  })
})

describe("POST /api/classic-liq preflight", () => {
  it("blocks a memo-less payout to a memo_required G... before signing", async () => {
    stubHorizon(true)
    const res = await post({ walletAddress: G })
    expect(res.status).toBe(422)
    expect(await res.json()).toMatchObject({ code: "MEMO_REQUIRED" })
    expect(ensureTrustlineBeforeClassicPayment).not.toHaveBeenCalled()
    expect(submitted.txs).toHaveLength(0)
  })

  it("rejects an invalid memo and a contract destination", async () => {
    stubHorizon(false)
    expect((await post({ walletAddress: G, memo: "x".repeat(40) })).status).toBe(400)
    expect((await post({ walletAddress: "CA3D5KRYM6CB7OWQ6TWYRR3Z4T7GNZLKERYNZGGA5SOAOPIFY6YQGAXE" })).status).toBe(400)
    expect(submitted.txs).toHaveLength(0)
  })

  it("sends the memo when the destination requires one", async () => {
    stubHorizon(true)
    const res = await post({ walletAddress: G, memo: "99", memoType: "id" })
    expect(res.status).toBe(200)
    const [tx] = submitted.txs
    expect(tx!.memo.type).toBe("id")
    expect(tx!.memo.value).toBe("99")
  })

  it("preserves the exact M... destination and muxedId in the Horizon payment", async () => {
    stubHorizon(true)
    const res = await post({ walletAddress: M })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ destination: M, muxedId: MUXED_ID })
    const [tx] = submitted.txs
    const op = TransactionBuilder.fromXDR(tx!.toXDR(), tx!.networkPassphrase).operations[0] as { destination: string }
    expect(op.destination).toBe(M)
    expect(MuxedAccount.fromAddress(op.destination, "0").id()).toBe(MUXED_ID)
  })
})
