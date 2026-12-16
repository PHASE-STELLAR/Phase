import { describe, it, vi } from "vitest"
import assert from "node:assert/strict"

import {
  executeBuybackAndBurn,
  getBuybackStats,
  listBuybackEvents,
} from "@/lib/buyback-burn"
import { getSecurityCounter, resetSecurityCounters } from "@/lib/security-counters"

const { scratch } = vi.hoisted(() => {
  const scratch = process.env.PHASE_SERVER_DATA_DIR as string
  process.env.PHASE_DATA_DIR = scratch
  process.env.PHASE_DATA_ROOT = scratch
  process.env.NEXT_PUBLIC_FEATURE_PHASE_146 = "1"
  process.env.FEATURE_PHASE_146 = "1"
  return { scratch }
})

function testExecuteBuybackAndBurn() {
  resetSecurityCounters()
  const result = executeBuybackAndBurn(10_000_000n, "protocol_treasury", "0xabc123")
  assert.equal(result.ok, true)
  assert.ok(result.event)
  assert.equal(result.event.amountSpentStroops, "10000000")
  assert.equal(result.event.phaselqBurnedStroops, "10000000")
  assert.equal(result.event.txHash, "0xabc123")
  assert.ok(getSecurityCounter("buyback_burn_executed") >= 1)

  const stats = getBuybackStats()
  assert.ok(BigInt(stats.totalSpentStroops) >= 10_000_000n)
  assert.ok(BigInt(stats.totalBurnedStroops) >= 10_000_000n)
  assert.ok(stats.eventCount >= 1)

  const events = listBuybackEvents()
  assert.ok(events.length >= 1)
  assert.equal(events[0].id, result.event.id)
}

function testRejectNonPositiveAmount() {
  const result = executeBuybackAndBurn(0n)
  assert.equal(result.ok, false)
  assert.match(result.error ?? "", /positive/i)
}

describe("buyback-burn", () => {
  it("execute buyback and burn", testExecuteBuybackAndBurn)
  it("reject non positive amount", testRejectNonPositiveAmount)
})
