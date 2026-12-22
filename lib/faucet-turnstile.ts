/**
 * Cloudflare Turnstile + Hashcash integration for sybil-resistant faucet claims.
 *
 * Triple check strategy:
 * 1. Turnstile (browser client-side bot check)
 * 2. Hashcash (proof-of-work challenge, prevents double-click)
 * 3. Sybil wallet-history scoring (on-chain account age + activity)
 *
 * If any check fails, the faucet claim is rejected.
 */

import { z } from "zod"

const TURNSTILE_VERIFY_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify"

export const TurnstileTokenSchema = z.string().trim().min(1).max(1024)
export const HashcashChallengeSchema = z.object({
  token: z.string().trim().min(32).max(128),
  difficulty: z.number().int().min(1).max(32).default(20),
  nonce: z.string().trim().min(8).max(64).default(() => Date.now().toString()),
})

export type HashcashChallenge = z.infer<typeof HashcashChallengeSchema>

export class FaucetTurnstileError extends Error {
  readonly code: "CONFIG_MISSING" | "VERIFY_FAILED" | "TOKEN_INVALID" | "TIMEOUT" | "HASHCASH_INVALID"
  readonly details?: unknown

  constructor(code: FaucetTurnstileError["code"], message: string, details?: unknown) {
    super(message)
    this.name = "FaucetTurnstileError"
    this.code = code
    this.details = details
  }
}

function getTurnstileSiteKey(): string {
  const key = process.env.NEXT_PUBLIC_CLOUDFLARE_TURNSTILE_SITE_KEY?.trim()
  if (!key) throw new FaucetTurnstileError("CONFIG_MISSING", "NEXT_PUBLIC_CLOUDFLARE_TURNSTILE_SITE_KEY not set")
  return key
}

function getTurnstileSecret(): string {
  const secret = process.env.CLOUDFLARE_TURNSTILE_SECRET?.trim()
  if (!secret) throw new FaucetTurnstileError("CONFIG_MISSING", "CLOUDFLARE_TURNSTILE_SECRET not set")
  return secret
}

export function turnstileSiteKeyConfigured(): boolean {
  return Boolean(process.env.NEXT_PUBLIC_CLOUDFLARE_TURNSTILE_SITE_KEY?.trim())
}

/**
 * Server-side verification of Turnstile token from client.
 * Returns true if token is valid and passes Turnstile check.
 */
export async function verifyTurnstileToken(
  token: string,
  remoteIp?: string,
): Promise<boolean> {
  try {
    const secret = getTurnstileSecret()
    const body = new URLSearchParams({
      secret,
      response: token,
      ...(remoteIp ? { remoteip: remoteIp } : {}),
    })

    const res = await fetch(TURNSTILE_VERIFY_URL, {
      method: "POST",
      body,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(8000),
    })

    if (!res.ok) {
      throw new FaucetTurnstileError("VERIFY_FAILED", `Turnstile API error: ${res.status}`)
    }

    const data = (await res.json()) as { success?: boolean; error_codes?: string[] }
    if (!data.success) {
      throw new FaucetTurnstileError("TOKEN_INVALID", `Turnstile rejected token: ${data.error_codes?.join(", ") ?? "unknown"}`)
    }

    return true
  } catch (e) {
    if (e instanceof FaucetTurnstileError) throw e
    if (e instanceof Error && e.name === "AbortError") {
      throw new FaucetTurnstileError("TIMEOUT", "Turnstile verification timeout")
    }
    throw new FaucetTurnstileError("VERIFY_FAILED", e instanceof Error ? e.message : String(e), e)
  }
}

/**
 * Generate a Hashcash challenge (nonce, difficulty).
 * Client must find a proof-of-work before submitting faucet claim.
 */
export function generateHashcashChallenge(difficulty = 20): HashcashChallenge {
  return {
    token: `faucet-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    difficulty,
    nonce: Date.now().toString(),
  }
}

/** Number of leading zero bits in a digest. */
export function leadingZeroBits(bytes: Uint8Array): number {
  let bits = 0
  for (const byte of bytes) {
    if (byte === 0) {
      bits += 8
      continue
    }
    bits += Math.clz32(byte) - 24
    break
  }
  return bits
}

/**
 * Verifies a hashcash proof. A proof is `token:nonce:counter`, valid when
 * SHA-256 of the whole string has at least `challenge.difficulty` leading zero bits.
 * Spike 563: the earlier check accepted any counter above 2^difficulty without hashing.
 */
export async function verifyHashcashProof(
  proof: string,
  challenge: HashcashChallenge,
): Promise<boolean> {
  try {
    const parts = proof.split(":")
    if (parts.length !== 3) return false
    const [token, nonce, counter] = parts
    if (token !== challenge.token || nonce !== challenge.nonce) return false
    if (!/^\d+$/.test(counter)) return false
    const digest = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(proof)),
    )
    return leadingZeroBits(digest) >= challenge.difficulty
  } catch {
    return false
  }
}

/** Server-signed hashcash challenge: the client cannot choose the difficulty or token. */
export type SignedHashcashChallenge = { challenge: HashcashChallenge; mac: string }

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  )
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)))
  return Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("")
}

/** Issues a challenge whose token and difficulty are bound by an HMAC under `secret`. */
export async function issueSignedHashcashChallenge(
  secret: string,
  difficulty: number,
): Promise<SignedHashcashChallenge> {
  const challenge = generateHashcashChallenge(difficulty)
  const mac = await hmacHex(secret, `${challenge.token}|${challenge.nonce}|${challenge.difficulty}`)
  return { challenge, mac }
}

/** True when the challenge was issued by this server with this secret. */
export async function verifySignedHashcashChallenge(
  signed: SignedHashcashChallenge,
  secret: string,
): Promise<boolean> {
  if (!secret) return false
  const expected = await hmacHex(
    secret,
    `${signed.challenge.token}|${signed.challenge.nonce}|${signed.challenge.difficulty}`,
  )
  // Constant-length comparison without early exit.
  if (expected.length !== signed.mac.length) return false
  let diff = 0
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signed.mac.charCodeAt(i)
  return diff === 0
}

/**
 * Single-use challenge tokens (spike 563). A solved challenge is accepted once.
 * In-memory: suitable for one instance. A multi-instance deployment needs a shared store.
 */
export class HashcashReplayGuard {
  private readonly used = new Map<string, number>()
  constructor(private readonly ttlMs = 15 * 60 * 1000, private readonly now: () => number = Date.now) {}

  /** Returns true the first time a token is seen within the TTL, false on reuse. */
  consume(token: string): boolean {
    const t = this.now()
    for (const [k, expires] of this.used) {
      if (expires <= t) this.used.delete(k)
    }
    if (this.used.has(token)) return false
    this.used.set(token, t + this.ttlMs)
    return true
  }
}

/** Process-wide replay guard for faucet hashcash proofs. */
export const hashcashReplayGuard = new HashcashReplayGuard()

/**
 * Client-side helper: iterate the counter until the proof passes verifyHashcashProof.
 * CPU-bound, to discourage bot mass-claims.
 */
export async function solveHashcashChallenge(
  challenge: HashcashChallenge,
  timeoutMs = 10000,
): Promise<string> {
  const start = Date.now()
  const maxCounter = Math.pow(2, challenge.difficulty + 4)
  for (let counter = 0; counter < maxCounter; counter++) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("Hashcash proof-of-work timeout")
    }
    const proof = `${challenge.token}:${challenge.nonce}:${counter}`
    if (await verifyHashcashProof(proof, challenge)) {
      return proof
    }
  }
  throw new Error("Could not solve hashcash challenge")
}

// ── Spike 672 (flag-gated): drop-lobby ticket binding ──
// Turnstile/hashcash verification is unchanged; lobby tickets bind (wallet, ticket_id)
// so a solved challenge cannot be replayed across wallets. Pure.
export function dropLobbyTicketBinding(wallet: string, ticketId: string): string {
  return `${wallet.toUpperCase()}:${ticketId}`;
}