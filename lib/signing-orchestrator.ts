/**
 * Unified Soroban sign-and-submit (spike 520 / issue #385, flag phase-294).
 *
 * Every screen that moves money (Chamber settle, trustline, faucet) repeated
 * the same sign → send → poll sequence, each with its own gaps:
 * - a Ledger asked to sign with a passphrase other than the app's network
 *   only logged a warning and signed anyway;
 * - the wallet's returned envelope was submitted without checking it is the
 *   transaction the app built;
 * - `TRY_AGAIN_LATER` from sendTransaction counted as sent, so the poll then
 *   timed out on a transaction the network never accepted;
 * - a poll that ran out of attempts reported "Transaction timeout" — a
 *   failure — while the transaction could still land before its maxTime, and
 *   the UI invited the user to sign again: a double settle.
 *
 * `signAndSubmitSoroban` closes those gaps with one result type. A
 * transaction whose outcome cannot be known yet is `pending`, with the time
 * after which re-signing is safe (its maxTime has passed, so it can no longer
 * be included). Failures carry a closed `code` for copy and counters.
 */

import { FeeBumpTransaction, TransactionBuilder, type Transaction } from "@stellar/stellar-sdk"
import { parsePhaseContractErrorCode, redactHostErrorMessage } from "@/lib/phase-host-error"
import { incSecurityCounter } from "@/lib/security-counters"

/** On-chain `#13` maps to BIOMETRIC_TRUST_GATE_CLOSED (see CLAUDE.md). */
export const TRUST_GATE_CONTRACT_ERROR = 13
/** Ledger close lag allowed after a transaction's maxTime before NOT_FOUND is final. */
export const MAX_TIME_SETTLE_MARGIN_MS = 10_000

export type SigningFailureCode =
  | "user_rejected"
  | "wallet_unavailable"
  | "network_mismatch"
  | "account_mismatch"
  | "tampered_envelope"
  | "timeout"
  | "popup_blocked"
  | "simulation_failed"
  | "submit_failed"
  | "tx_failed"
  | "tx_not_found"
  | "contract_error"
  | "trust_gate_closed"
  | "unknown"

export type SignAndSubmitResult =
  | { status: "success"; hash: string; attempts: { send: number; poll: number } }
  /** Outcome unknown: do not sign again before `safeToRetryAt`. */
  | { status: "pending"; hash: string; safeToRetryAt: number }
  | {
      status: "failed"
      code: SigningFailureCode
      /** True when building a fresh transaction and signing again is safe. */
      retryable: boolean
      hash?: string
      contractErrorCode?: number
      /** Redacted detail for logs; never shown raw to users. */
      detail?: string
    }

export type RawSendStatus = "PENDING" | "DUPLICATE" | "TRY_AGAIN_LATER" | "ERROR"
export type RawTxStatus = "SUCCESS" | "FAILED" | "NOT_FOUND"

export type SignAndSubmitDeps = {
  /** The network this app runs on; anything else is refused before the wallet opens. */
  expectedPassphrase: string
  sign(xdr: string, opts: { networkPassphrase: string; address: string }): Promise<{ signedXdr?: string; error?: string }>
  send(signedXdr: string): Promise<{ status: RawSendStatus; hash: string; errorDetail?: string }>
  getStatus(hash: string): Promise<{ status: RawTxStatus; resultDetail?: string }>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  sendAttempts?: number
  pollAttempts?: number
  pollIntervalMs?: number
  /** Backoff between send attempts (1s, 2s, 4s by default). */
  backoffMs?: (failureIndex: number) => number
}

export type SignAndSubmitInput = {
  xdr: string
  address: string
  networkPassphrase: string
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))
const defaultBackoff = (i: number) => 1000 * 2 ** Math.min(i, 2)

/** Maps a wallet / transport error message to a closed code. */
export function classifyWalletError(raw: string): SigningFailureCode {
  const msg = raw.toLowerCase()
  if (/0x6985|denied|rejected|declined|cancel|user refused/.test(msg)) return "user_rejected"
  if (/popup|pop-up|window.*blocked|blocked.*window/.test(msg)) return "popup_blocked"
  if (/passphrase|network mismatch|wrong network|red desconocida/.test(msg)) return "network_mismatch"
  if (/timeout|timed out|tiempo de espera/.test(msg)) return "timeout"
  if (/no wallet|not installed|not connected|sin wallet|transport|webusb|hid|usb|0x6e00|locked|disconnected/.test(msg)) {
    return "wallet_unavailable"
  }
  return "unknown"
}

function failed(
  code: SigningFailureCode,
  extra: Partial<Extract<SignAndSubmitResult, { status: "failed" }>> = {},
): SignAndSubmitResult {
  incSecurityCounter("wallet_sign_failed", 1, code)
  const retryable = extra.retryable ?? !["network_mismatch", "account_mismatch", "tampered_envelope", "trust_gate_closed"].includes(code)
  return { status: "failed", code, retryable, ...extra, ...(extra.detail ? { detail: redactHostErrorMessage(extra.detail) } : {}) }
}

function contractFailure(detail: string, hash?: string): SignAndSubmitResult {
  const contractErrorCode = parsePhaseContractErrorCode(detail)
  if (contractErrorCode === TRUST_GATE_CONTRACT_ERROR) {
    return failed("trust_gate_closed", { hash, contractErrorCode, detail })
  }
  if (contractErrorCode !== null) return failed("contract_error", { hash, contractErrorCode, detail })
  return failed(hash ? "tx_failed" : "submit_failed", { hash, detail })
}

function innerTransaction(xdr: string, passphrase: string): Transaction {
  const parsed = TransactionBuilder.fromXDR(xdr, passphrase)
  return parsed instanceof FeeBumpTransaction ? parsed.innerTransaction : (parsed as Transaction)
}

export async function signAndSubmitSoroban(
  input: SignAndSubmitInput,
  deps: SignAndSubmitDeps,
): Promise<SignAndSubmitResult> {
  const now = deps.now ?? Date.now
  const sleep = deps.sleep ?? defaultSleep
  const backoff = deps.backoffMs ?? defaultBackoff
  const sendAttempts = deps.sendAttempts ?? 3
  const pollAttempts = deps.pollAttempts ?? 15
  const pollIntervalMs = deps.pollIntervalMs ?? 2000

  // 1. Network: refuse before the wallet opens, for every wallet type.
  if (input.networkPassphrase !== deps.expectedPassphrase) return failed("network_mismatch")

  // 2. The envelope must be for this network and signed by the connected account.
  let unsigned: Transaction
  try {
    unsigned = innerTransaction(input.xdr, deps.expectedPassphrase)
  } catch {
    return failed("simulation_failed", { detail: "unparseable transaction envelope" })
  }
  if (unsigned.source !== input.address) return failed("account_mismatch")
  const maxTimeMs = Number(unsigned.timeBounds?.maxTime ?? 0) * 1000

  // 3. Sign.
  let signed: { signedXdr?: string; error?: string }
  try {
    signed = await deps.sign(input.xdr, { networkPassphrase: input.networkPassphrase, address: input.address })
  } catch (error) {
    signed = { error: error instanceof Error ? error.message : String(error) }
  }
  if (signed.error || !signed.signedXdr) {
    const detail = signed.error ?? "wallet returned no envelope"
    return failed(classifyWalletError(detail), { detail })
  }

  // 4. Zero trust in the wallet: it must return the transaction we built.
  let signedTx: Transaction
  try {
    signedTx = innerTransaction(signed.signedXdr, deps.expectedPassphrase)
  } catch {
    return failed("tampered_envelope")
  }
  if (!signedTx.hash().equals(unsigned.hash())) return failed("tampered_envelope")
  const hash = signedTx.hash().toString("hex")

  // A signature that came back after maxTime cannot be included (txTooLate):
  // ask for a fresh transaction instead of sending a certain failure.
  if (maxTimeMs > 0 && now() > maxTimeMs) return failed("timeout", { detail: "signed after the transaction's maxTime" })

  // 5. Send with bounded retries. DUPLICATE means an earlier attempt reached the network.
  let sendCount = 0
  let accepted = false
  for (let attempt = 0; attempt < sendAttempts; attempt++) {
    if (attempt > 0) {
      incSecurityCounter("wallet_sign_retried")
      await sleep(backoff(attempt - 1))
    }
    sendCount += 1
    let sent: Awaited<ReturnType<SignAndSubmitDeps["send"]>>
    try {
      sent = await deps.send(signed.signedXdr)
    } catch {
      continue
    }
    if (sent.status === "PENDING" || sent.status === "DUPLICATE") {
      accepted = true
      break
    }
    if (sent.status === "ERROR") {
      const detail = sent.errorDetail ?? ""
      if (/txTooLate/i.test(detail)) return failed("timeout", { hash, detail })
      if (/txBadSeq/i.test(detail)) return failed("submit_failed", { hash, detail, retryable: true })
      return contractFailure(detail)
    }
    // TRY_AGAIN_LATER: the network did not take it; back off and resend.
  }
  if (!accepted) {
    // Every send threw or was refused: the tx may still have reached a node.
    // Treat it as in flight until maxTime, never as safe to re-sign right away.
    return maxTimeMs > 0 && now() <= maxTimeMs + MAX_TIME_SETTLE_MARGIN_MS
      ? pendingOrFinal(hash, maxTimeMs, deps, now)
      : failed("submit_failed", { hash })
  }
  incSecurityCounter("wallet_sign_submitted")

  // 6. Poll.
  for (let i = 0; i < pollAttempts; i++) {
    await sleep(pollIntervalMs)
    let state: Awaited<ReturnType<SignAndSubmitDeps["getStatus"]>>
    try {
      state = await deps.getStatus(hash)
    } catch {
      continue
    }
    if (state.status === "SUCCESS") return { status: "success", hash, attempts: { send: sendCount, poll: i + 1 } }
    if (state.status === "FAILED") return contractFailure(state.resultDetail ?? "", hash)
  }
  return pendingOrFinal(hash, maxTimeMs, deps, now)
}

/**
 * The poll ran out. Before maxTime (+ margin) the transaction can still land,
 * so the answer is `pending`. After it, one last lookup decides: NOT_FOUND is
 * now final and a fresh transaction is safe.
 */
async function pendingOrFinal(
  hash: string,
  maxTimeMs: number,
  deps: SignAndSubmitDeps,
  now: () => number,
): Promise<SignAndSubmitResult> {
  const safeToRetryAt = (maxTimeMs > 0 ? maxTimeMs : now()) + MAX_TIME_SETTLE_MARGIN_MS
  if (now() < safeToRetryAt) return { status: "pending", hash, safeToRetryAt }
  try {
    const state = await deps.getStatus(hash)
    if (state.status === "SUCCESS") return { status: "success", hash, attempts: { send: 0, poll: 0 } }
    if (state.status === "FAILED") return contractFailure(state.resultDetail ?? "", hash)
    return failed("tx_not_found", { hash, retryable: true })
  } catch {
    return { status: "pending", hash, safeToRetryAt: now() + MAX_TIME_SETTLE_MARGIN_MS }
  }
}
