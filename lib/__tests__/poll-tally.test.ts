import { describe, it, expect } from "vitest"
import { tallyPollSignal } from "@/lib/poll-tally"
import type { Signal } from "@/lib/signal-store"

const A = "GAAAA"
const B = "GBBBB"
const C = "GCCCC"

function pollSignal(options: { id: string; voters: string[] }[]): Signal {
  return { id: "sig_1", poll: { options: options.map((o) => ({ ...o, text: o.id })) } } as unknown as Signal
}

const snapshot = {
  ledger: 1,
  takenAt: 0,
  balances: { [A]: "1", [B]: "1", [C]: "1" },
}

describe("tallyPollSignal (#609)", () => {
  it("counts each voter once under the chosen option", () => {
    const tally = tallyPollSignal(
      pollSignal([
        { id: "yes", voters: [A, B] },
        { id: "no", voters: [C] },
      ]),
      { snapshot }
    )

    expect(tally).not.toBeNull()
    const yes = tally!.options.find((o) => o.id === "yes")
    const no = tally!.options.find((o) => o.id === "no")
    expect(yes?.weight).toBe("2")
    expect(no?.weight).toBe("1")
  })

  it("excludes a wallet that voted under two options", () => {
    const tally = tallyPollSignal(
      pollSignal([
        { id: "yes", voters: [A] },
        { id: "no", voters: [A] },
      ]),
      { snapshot }
    )

    expect(tally!.excluded.some((e) => e.wallet === A && e.reason === "duplicate_vote")).toBe(true)
  })

  it("returns null for a signal that is not a poll", () => {
    expect(tallyPollSignal({ id: "sig_2" } as unknown as Signal, { snapshot })).toBeNull()
  })
})
