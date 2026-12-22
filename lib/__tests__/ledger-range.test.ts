import { describe, expect, it } from "vitest"
import {
  ReorgTooDeepError,
  advanceCheckpoint,
  findRewindCheckpoint,
  planBackfill,
} from "@/lib/event-indexer/ledger-range"

describe("planBackfill", () => {
  it("covers the inclusive range with no gaps or overlaps", () => {
    expect(planBackfill(1, 10, 4)).toEqual([
      { from: 1, to: 4 },
      { from: 5, to: 8 },
      { from: 9, to: 10 },
    ])
  })

  it("returns one range when the chunk covers the whole span", () => {
    expect(planBackfill(5, 5, 100)).toEqual([{ from: 5, to: 5 }])
  })

  it("rejects invalid input", () => {
    expect(() => planBackfill(10, 5, 4)).toThrow(RangeError)
    expect(() => planBackfill(1, 5, 0)).toThrow(RangeError)
  })
})

describe("findRewindCheckpoint", () => {
  it("returns null when the stored hash still matches", () => {
    expect(findRewindCheckpoint({ ledger: 50, hash: "a" }, () => "a")).toBeNull()
  })

  it("walks back to the last agreeing ledger after a reorg", () => {
    const chain: Record<number, string> = { 50: "new50", 49: "new49", 48: "old48" }
    const rewind = findRewindCheckpoint({ ledger: 50, hash: "old50" }, (l) => chain[l])
    expect(rewind).toEqual({ ledger: 48, hash: "old48" })
  })

  it("throws past the maximum depth", () => {
    expect(() => findRewindCheckpoint({ ledger: 50, hash: "x" }, () => "other", 5)).toThrow(ReorgTooDeepError)
  })
})

describe("advanceCheckpoint", () => {
  it("never moves the cursor backwards", () => {
    const current = { ledger: 10, hash: "a" }
    expect(advanceCheckpoint(current, { ledger: 9, hash: "b" })).toBe(current)
    expect(advanceCheckpoint(current, { ledger: 11, hash: "c" })).toEqual({ ledger: 11, hash: "c" })
  })
})
