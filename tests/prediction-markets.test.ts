import { describe, it, vi } from "vitest"
import assert from "node:assert/strict"

import {
  createPredictionMarket,
  buyPredictionShares,
  resolvePredictionMarket,
  claimPredictionPayout,
  listPredictionMarkets,
  getPositionsForWallet,
  challengePredictionResolution,
  castPredictionResolutionVote,
  finalizePredictionResolution,
  getPredictionResolutionLog,
  verifyPredictionResolutionLog,
} from "@/lib/prediction-markets"
import { getSecurityCounter, resetSecurityCounters } from "@/lib/security-counters"

const { scratch } = vi.hoisted(() => {
  const scratch = process.env.PHASE_SERVER_DATA_DIR as string
  process.env.PHASE_DATA_DIR = scratch
  process.env.PHASE_DATA_ROOT = scratch
  process.env.NEXT_PUBLIC_FEATURE_PHASE_149 = "1"
  process.env.FEATURE_PHASE_149 = "1"
  return { scratch }
})

const ALICE = "GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN"
const BOB = "GC3C4AKRBQLHOJ45U4XGNCESAMCRAFODXKCEOG7TFAXK5RZWCR4GWRPFP"

function testMarketLifecycle() {
  resetSecurityCounters()
  const closesAt = Date.now() + 3600_000
  const market = createPredictionMarket(
    "Will Drop #10 sell out within 24 hours?",
    "drop_outcome",
    closesAt,
    10,
    10_000_000n, // 1 PHASELQ seed pool
  )

  assert.equal(market.status, "active")
  assert.equal(market.outcomeYesPool, "5000000")
  assert.equal(market.outcomeNoPool, "5000000")
  assert.ok(getSecurityCounter("prediction_market_created") >= 1)

  // Alice bets 10_000_000 on YES
  const aliceRes = buyPredictionShares(market.id, ALICE, "YES", 10_000_000n)
  assert.equal(aliceRes.ok, true)
  assert.ok(aliceRes.position)
  assert.equal(aliceRes.position.outcome, "YES")
  assert.ok(aliceRes.position.shares > 0)
  assert.ok(getSecurityCounter("prediction_position_opened") >= 1)

  // Bob bets 5_000_000 on NO
  const bobRes = buyPredictionShares(market.id, BOB, "NO", 5_000_000n)
  assert.equal(bobRes.ok, true)

  // Verify positions
  const alicePositions = getPositionsForWallet(ALICE)
  assert.equal(alicePositions.length, 1)

  // Resolve to YES
  const resolveRes = resolvePredictionMarket(market.id, "YES")
  assert.equal(resolveRes.ok, true)
  assert.ok(getSecurityCounter("prediction_market_resolved") >= 1)

  // Alice claims payout
  const claimRes = claimPredictionPayout(aliceRes.position.id, ALICE)
  assert.equal(claimRes.ok, true)
  assert.ok(BigInt(claimRes.payoutStroops || "0") > 0n)
  assert.ok(getSecurityCounter("prediction_payout_claimed") >= 1)

  // Bob tries to claim on losing outcome
  const bobClaim = claimPredictionPayout(bobRes.position!.id, BOB)
  assert.equal(bobClaim.ok, false)
  assert.match(bobClaim.error ?? "", /losing outcome/i)
}

function testDisputedResolutionStateMachine() {
  process.env.NEXT_PUBLIC_FEATURE_PHASE_197 = "1"
  process.env.FEATURE_PHASE_197 = "1"
  process.env.NEXT_PUBLIC_FEATURE_PHASE_176 = "1"
  process.env.FEATURE_PHASE_176 = "1"
  const now = 2_000_000_000_000
  const market = createPredictionMarket("Dispute test", "drop_outcome", now - 1, null, 10_000_000n, now, ALICE)

  assert.equal(resolvePredictionMarket(market.id, "YES", ALICE, 1, now).ok, true)
  assert.equal(resolvePredictionMarket(market.id, "YES", ALICE, 1, now).ok, false)
  const challenge = challengePredictionResolution({
    marketId: market.id,
    wallet: BOB,
    evidenceCid: `bafy${"a".repeat(30)}`,
    expectedVersion: 2,
    nowMs: now + 1,
  })
  assert.equal(challenge.ok, true)
  assert.equal(castPredictionResolutionVote({ marketId: market.id, wallet: ALICE, outcome: "NO", expectedVersion: 3, nowMs: now + 2 }).ok, true)
  assert.equal(castPredictionResolutionVote({ marketId: market.id, wallet: ALICE, outcome: "YES", expectedVersion: 4, nowMs: now + 3 }).ok, false)
  assert.equal(castPredictionResolutionVote({ marketId: market.id, wallet: BOB, outcome: "NO", expectedVersion: 4, nowMs: now + 4 }).ok, true)

  const finalized = finalizePredictionResolution({ marketId: market.id, expectedVersion: 5, nowMs: now + 24 * 60 * 60 * 1000 + 2 })
  assert.equal(finalized.ok, true)
  assert.equal(finalized.outcome, "NO")
  assert.equal(listPredictionMarkets("resolved").find((item) => item.id === market.id)?.resolvedOutcome, "NO")
  const log = getPredictionResolutionLog(market.id)
  assert.deepEqual(log.map((entry) => entry.action), ["proposed", "challenged", "voted", "voted", "resolved"])
  assert.equal(verifyPredictionResolutionLog(market.id), true)
}

describe("prediction-markets", () => {
  it("market lifecycle", testMarketLifecycle)
  it("disputed resolution state machine", testDisputedResolutionStateMachine)
})
