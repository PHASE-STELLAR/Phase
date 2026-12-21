/**
 * Spike 520 / issue #385 — unified sign-and-submit.
 *
 * Run: npx vitest run tests/signing-orchestrator.test.ts
 */
import { beforeEach, describe, expect, it } from "vitest"
import { Account, Keypair, Networks, Operation, TransactionBuilder, Asset } from "@stellar/stellar-sdk"

import {
  classifyWalletError,
  MAX_TIME_SETTLE_MARGIN_MS,
  signAndSubmitSoroban,
  type RawSendStatus,
  type RawTxStatus,
  type SignAndSubmitDeps,
} from "@/lib/signing-orchestrator"
import { getSecurityCounter, resetSecurityCounters } from "@/lib/security-counters"
import { pickSigningCopy, PHASE_SIGNING_COPY } from "@/lib/phase-copy"

const user = Keypair.random()
const NOW = Date.UTC(2026, 11, 21, 12, 0, 0)
const MAX_TIME_S = NOW / 1000 + 600

function buildXdr(source = user.publicKey(), passphrase = Networks.TESTNET, maxTime = MAX_TIME_S): string {
  return new TransactionBuilder(new Account(source, "100"), { fee: "100", networkPassphrase: passphrase })
    .addOperation(Operation.payment({ destination: Keypair.random().publicKey(), asset: Asset.native(), amount: "1" }))
    .setTimebounds(0, maxTime)
    .build()
    .toXDR()
}

function signWith(kp: Keypair, xdr: string, passphrase = Networks.TESTNET): string {
  const tx = TransactionBuilder.fromXDR(xdr, passphrase)
  tx.sign(kp)
  return tx.toXDR()
}

type Script = { send: Array<RawSendStatus | "throw">; poll: Array<RawTxStatus | "throw">; detail?: string }

function harness(script: Script, overrides: Partial<SignAndSubmitDeps> = {}) {
  let clock = NOW
  const calls = { sign: 0, send: 0, poll: 0 }
  const deps: SignAndSubmitDeps = {
    expectedPassphrase: Networks.TESTNET,
    sign: async (xdr) => {
      calls.sign += 1
      return { signedXdr: signWith(user, xdr) }
    },
    send: async (signed) => {
      const step = script.send[Math.min(calls.send, script.send.length - 1)]
      calls.send += 1
      if (step === "throw") throw new Error("ECONNRESET")
      const hash = TransactionBuilder.fromXDR(signed, Networks.TESTNET).hash().toString("hex")
      return { status: step, hash, errorDetail: script.detail }
    },
    getStatus: async () => {
      const step = script.poll[Math.min(calls.poll, script.poll.length - 1)]
      calls.poll += 1
      if (step === "throw") throw new Error("rpc 503")
      return { status: step, resultDetail: script.detail }
    },
    now: () => clock,
    sleep: async (ms) => {
      clock += ms
    },
    pollAttempts: 5,
    ...overrides,
  }
  return { deps, calls, advance: (ms: number) => (clock += ms) }
}

const input = (xdr = buildXdr()) => ({ xdr, address: user.publicKey(), networkPassphrase: Networks.TESTNET })

beforeEach(() => resetSecurityCounters())

describe("signAndSubmitSoroban guards (spike 520)", () => {
  it("refuses another network before the wallet opens", async () => {
    const { deps, calls } = harness({ send: ["PENDING"], poll: ["SUCCESS"] })
    const out = await signAndSubmitSoroban({ ...input(), networkPassphrase: Networks.PUBLIC }, deps)
    expect(out).toMatchObject({ status: "failed", code: "network_mismatch", retryable: false })
    expect(calls.sign).toBe(0)
  })

  it("refuses a transaction built for another account", async () => {
    const { deps, calls } = harness({ send: ["PENDING"], poll: ["SUCCESS"] })
    const out = await signAndSubmitSoroban(input(buildXdr(Keypair.random().publicKey())), deps)
    expect(out).toMatchObject({ status: "failed", code: "account_mismatch" })
    expect(calls.sign).toBe(0)
  })

  it("refuses an envelope the wallet swapped for a different transaction", async () => {
    const { deps, calls } = harness(
      { send: ["PENDING"], poll: ["SUCCESS"] },
      { sign: async () => ({ signedXdr: signWith(user, buildXdr()) }) },
    )
    const out = await signAndSubmitSoroban(input(), deps)
    expect(out).toMatchObject({ status: "failed", code: "tampered_envelope", retryable: false })
    expect(calls.send).toBe(0)
  })

  it("does not send a signature that came back after maxTime", async () => {
    const { deps, calls, advance } = harness({ send: ["PENDING"], poll: ["SUCCESS"] })
    deps.sign = async (xdr) => {
      advance(601_000) // the user left the wallet prompt open past maxTime
      return { signedXdr: signWith(user, xdr) }
    }
    const out = await signAndSubmitSoroban(input(), deps)
    expect(out).toMatchObject({ status: "failed", code: "timeout" })
    expect(calls.send).toBe(0)
  })

  it("normalizes wallet errors to closed codes", async () => {
    expect(classifyWalletError("User declined access")).toBe("user_rejected")
    expect(classifyWalletError("Ledger: 0x6985")).toBe("user_rejected")
    expect(classifyWalletError("Popup window blocked by the browser")).toBe("popup_blocked")
    expect(classifyWalletError("WebUSB transport error")).toBe("wallet_unavailable")
    expect(classifyWalletError("No wallet has been connected")).toBe("wallet_unavailable")
    expect(classifyWalletError("Ledger sign timeout")).toBe("timeout")
    expect(classifyWalletError("something odd")).toBe("unknown")

    const { deps } = harness({ send: ["PENDING"], poll: ["SUCCESS"] }, { sign: async () => ({ error: "User rejected the request" }) })
    expect(await signAndSubmitSoroban(input(), deps)).toMatchObject({ status: "failed", code: "user_rejected", retryable: true })
    expect(getSecurityCounter("wallet_sign_failed")).toBe(1)
  })
})

describe("send and poll (spike 520)", () => {
  it("succeeds once the ledger confirms", async () => {
    const { deps, calls } = harness({ send: ["PENDING"], poll: ["NOT_FOUND", "NOT_FOUND", "SUCCESS"] })
    const out = await signAndSubmitSoroban(input(), deps)
    expect(out).toMatchObject({ status: "success", attempts: { send: 1, poll: 3 } })
    expect(calls.sign).toBe(1)
    expect(getSecurityCounter("wallet_sign_submitted")).toBe(1)
  })

  it("resends after TRY_AGAIN_LATER instead of polling a transaction the network refused", async () => {
    const { deps, calls } = harness({ send: ["TRY_AGAIN_LATER", "PENDING"], poll: ["SUCCESS"] })
    const out = await signAndSubmitSoroban(input(), deps)
    expect(out.status).toBe("success")
    expect(calls.send).toBe(2)
    expect(getSecurityCounter("wallet_sign_retried")).toBe(1)
  })

  it("treats DUPLICATE after a lost response as sent, signing only once", async () => {
    const { deps, calls } = harness({ send: ["throw", "DUPLICATE"], poll: ["SUCCESS"] })
    const out = await signAndSubmitSoroban(input(), deps)
    expect(out.status).toBe("success")
    expect(calls.sign).toBe(1)
  })

  it("reports pending — not failed — when the poll runs out before maxTime", async () => {
    const { deps } = harness({ send: ["PENDING"], poll: ["NOT_FOUND"] })
    const out = await signAndSubmitSoroban(input(), deps)
    expect(out).toMatchObject({ status: "pending", safeToRetryAt: MAX_TIME_S * 1000 + MAX_TIME_SETTLE_MARGIN_MS })
  })

  it("after maxTime, a final NOT_FOUND is a safe-to-retry failure", async () => {
    const short = buildXdr(user.publicKey(), Networks.TESTNET, NOW / 1000 + 5)
    const { deps } = harness({ send: ["PENDING"], poll: ["NOT_FOUND"] }, { pollIntervalMs: 5_000 })
    const out = await signAndSubmitSoroban(input(short), deps)
    expect(out).toMatchObject({ status: "failed", code: "tx_not_found", retryable: true })
  })

  it("after maxTime, a late SUCCESS is still success", async () => {
    const short = buildXdr(user.publicKey(), Networks.TESTNET, NOW / 1000 + 5)
    const { deps } = harness({ send: ["PENDING"], poll: ["NOT_FOUND", "NOT_FOUND", "NOT_FOUND", "NOT_FOUND", "NOT_FOUND", "SUCCESS"] }, { pollIntervalMs: 5_000 })
    expect((await signAndSubmitSoroban(input(short), deps)).status).toBe("success")
  })

  it("every send throwing is pending until maxTime: the tx may have reached a node", async () => {
    const { deps } = harness({ send: ["throw"], poll: ["NOT_FOUND"] })
    expect((await signAndSubmitSoroban(input(), deps)).status).toBe("pending")
  })

  it("maps contract error #13 to the trust gate and keeps other contract codes", async () => {
    const gate = harness({ send: ["PENDING"], poll: ["FAILED"], detail: "HostError: Error(Contract, #13)" })
    expect(await signAndSubmitSoroban(input(), gate.deps)).toMatchObject({
      status: "failed",
      code: "trust_gate_closed",
      contractErrorCode: 13,
      retryable: false,
    })
    const other = harness({ send: ["PENDING"], poll: ["FAILED"], detail: "HostError: Error(Contract, #2)" })
    expect(await signAndSubmitSoroban(input(), other.deps)).toMatchObject({ code: "contract_error", contractErrorCode: 2 })
  })

  it("txTooLate at send is a timeout, not a generic failure", async () => {
    const { deps } = harness({ send: ["ERROR"], poll: ["SUCCESS"], detail: '{"errorResult":"txTooLate"}' })
    expect(await signAndSubmitSoroban(input(), deps)).toMatchObject({ status: "failed", code: "timeout" })
  })

  it("redacts secrets from failure detail", async () => {
    const secret = Keypair.random().secret()
    const { deps } = harness({ send: ["ERROR"], poll: ["SUCCESS"], detail: `boom ${secret}` })
    const out = await signAndSubmitSoroban(input(), deps)
    expect(JSON.stringify(out)).not.toContain(secret)
  })
})

describe("signing copy (spike 520)", () => {
  it("has EN and ES text for every outcome and keeps the #13 marker", () => {
    expect(Object.keys(PHASE_SIGNING_COPY.es).sort()).toEqual(Object.keys(PHASE_SIGNING_COPY.en).sort())
    expect(pickSigningCopy("es", "trust_gate_closed")).toBe("[ ERROR: BIOMETRIC_TRUST_GATE_CLOSED ]")
    expect(pickSigningCopy("en", "no_such_code")).toBe(PHASE_SIGNING_COPY.en.unknown)
  })
})
