import { describe, expect, test, vi } from "vitest"

vi.hoisted(() => {
  process.env.SETTLEMENT_STORE_PATH = `${process.env.PHASE_SERVER_DATA_DIR}/used-settlements.json`
})

import { isSettlementUsed, markSettlementUsedIfUnused } from "@/lib/settlement-store"

describe("settlement replay protection", () => {
  test("rejects on second use of same transaction hash", async () => {
    const txHash = "abc123"
    expect(await isSettlementUsed(txHash)).toBe(false)
    expect(await markSettlementUsedIfUnused(txHash)).toBe(true)
    expect(await isSettlementUsed(txHash)).toBe(true)
    expect(await markSettlementUsedIfUnused(txHash)).toBe(false)
  })
})
