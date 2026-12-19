/**
 * Spike 561 core: m-of-n approval verification for admin actions.
 * Pure: signers are Stellar public keys. Each approval is an ed25519 signature over a
 * canonical message that binds the action, its nonce and its expiry, so an approval
 * cannot be replayed for another action, reused, or used after it expires.
 */
import { Keypair } from "@stellar/stellar-sdk"

export type AdminAction = { id: string; payload: string }
export type Approval = { signer: string; signature: string }
export type ApprovalPolicy = { signers: string[]; threshold: number }

export function canonicalApprovalMessage(action: AdminAction, nonce: string, expiresAt: number): string {
  return ["phase-admin-approval-v1", action.id, nonce, String(expiresAt), action.payload].join("\n")
}

export function verifyThreshold(args: {
  action: AdminAction
  nonce: string
  expiresAt: number
  now: number
  policy: ApprovalPolicy
  approvals: Approval[]
  consumedNonces: Set<string>
}): { ok: true } | { ok: false; reason: string } {
  const { action, nonce, expiresAt, now, policy, approvals, consumedNonces } = args
  if (policy.threshold < 1 || policy.threshold > policy.signers.length) {
    return { ok: false, reason: "invalid policy" }
  }
  if (now >= expiresAt) return { ok: false, reason: "expired" }
  if (consumedNonces.has(nonce)) return { ok: false, reason: "replayed" }

  const message = Buffer.from(canonicalApprovalMessage(action, nonce, expiresAt), "utf8")
  const allowed = new Set(policy.signers)
  const counted = new Set<string>()
  for (const approval of approvals) {
    // Each signer counts once, and only if it is in the policy set.
    if (!allowed.has(approval.signer) || counted.has(approval.signer)) continue
    try {
      const ok = Keypair.fromPublicKey(approval.signer).verify(
        message,
        Buffer.from(approval.signature, "base64"),
      )
      if (ok) counted.add(approval.signer)
    } catch {
      // A malformed key or signature counts as no approval.
    }
  }
  if (counted.size < policy.threshold) {
    return { ok: false, reason: `threshold not met: ${counted.size}/${policy.threshold}` }
  }
  return { ok: true }
}
