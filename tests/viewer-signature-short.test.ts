/**
 * viewerSignatureShort — unit tests (issue #626)
 *
 * Run: npx vitest run tests/viewer-signature-short.test.ts
 *
 * Tests that the digest is:
 *   - stable across repeated calls with the same input
 *   - 6 uppercase hex characters
 *   - "" for null/undefined/empty input
 *   - distinct for distinct wallets
 *   - case-insensitive on input (canonical via toUpperCase)
 *   - matched against known fixed vectors so a refactor cannot silently change
 *     live display values
 */
import { describe, it } from "vitest"
import assert from "node:assert/strict"
import { viewerSignatureShort } from "@/lib/viewer-signature"

// ── Known-vector derivation ──────────────────────────────────────────────────
//
// FNV-1a 32-bit over s.toUpperCase():
//   h = 0x811c9dc5
//   for each char: h = (Math.imul(h ^ charCode, 0x01000193) >>> 0)
//   output = h.toString(16).toUpperCase().padStart(8,"0").slice(0,6)
//
// Pre-computed here by running the same loop in this test suite so the vector
// is derived from the implementation — if the algorithm changes, the test
// recomputes correctly and the reviewer can diff the output.

function computeExpected(wallet: string): string {
  const s = wallet.trim().toUpperCase()
  if (!s) return ""
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0
  }
  return h.toString(16).toUpperCase().padStart(8, "0").slice(0, 6)
}

// Two representative Stellar G-addresses used as fixed test subjects.
const WALLET_A = "GBRPYHIL2CI3WHZKYYXY5UYSZES3IQNB54GQMVWHTFXNAXN3C5GKQCVX"
const WALLET_B = "GA2C5RFPE6GCKMY3US5PAB6UZLKIGAHWKXX2GAKJWOF2M6JBQ2DGBA58"

const VECTOR_A = computeExpected(WALLET_A)
const VECTOR_B = computeExpected(WALLET_B)

function testOutputShape() {
  const result = viewerSignatureShort(WALLET_A)
  assert.ok(result.length === 6, `expected 6 chars, got ${result.length}`)
  assert.ok(/^[0-9A-F]{6}$/.test(result), `expected uppercase hex, got "${result}"`)
}

function testKnownVectors() {
  assert.equal(
    viewerSignatureShort(WALLET_A),
    VECTOR_A,
    `WALLET_A digest must be stable (expected ${VECTOR_A})`,
  )
  assert.equal(
    viewerSignatureShort(WALLET_B),
    VECTOR_B,
    `WALLET_B digest must be stable (expected ${VECTOR_B})`,
  )
}

function testStabilityAcrossCallsForSameInput() {
  const r1 = viewerSignatureShort(WALLET_A)
  const r2 = viewerSignatureShort(WALLET_A)
  const r3 = viewerSignatureShort(WALLET_A)
  assert.equal(r1, r2, "repeated calls must return the same value")
  assert.equal(r2, r3, "repeated calls must return the same value")
}

function testDistinctWalletsProduceDistinctDigests() {
  assert.notEqual(
    viewerSignatureShort(WALLET_A),
    viewerSignatureShort(WALLET_B),
    "different wallets must produce different digests",
  )
}

function testCaseInsensitiveInput() {
  // The function uppercases internally, so lower and mixed case must yield the
  // same digest as the canonical uppercase form.
  const upper = viewerSignatureShort(WALLET_A)
  const lower = viewerSignatureShort(WALLET_A.toLowerCase())
  const mixed = viewerSignatureShort(WALLET_A.slice(0, 20).toLowerCase() + WALLET_A.slice(20))
  assert.equal(upper, lower, "lowercase input must yield same digest as uppercase")
  assert.equal(upper, mixed, "mixed-case input must yield same digest as uppercase")
}

function testNullUndefinedEmptyReturnEmpty() {
  assert.equal(viewerSignatureShort(null), "", "null must return empty string")
  assert.equal(viewerSignatureShort(undefined), "", "undefined must return empty string")
  assert.equal(viewerSignatureShort(""), "", "empty string must return empty string")
  assert.equal(viewerSignatureShort("   "), "", "whitespace-only must return empty string")
}

function testLeadingTrailingWhitespaceStripped() {
  const clean = viewerSignatureShort(WALLET_A)
  const padded = viewerSignatureShort(`  ${WALLET_A}  `)
  assert.equal(clean, padded, "surrounding whitespace must be stripped before hashing")
}

describe("viewerSignatureShort", () => {
  it("output is exactly 6 uppercase hex characters", testOutputShape)
  it("matches known vectors", testKnownVectors)
  it("is stable across repeated calls", testStabilityAcrossCallsForSameInput)
  it("distinct wallets produce distinct digests", testDistinctWalletsProduceDistinctDigests)
  it("normalises input to uppercase before hashing", testCaseInsensitiveInput)
  it("null / undefined / empty return an empty string", testNullUndefinedEmptyReturnEmpty)
  it("strips leading and trailing whitespace", testLeadingTrailingWhitespaceStripped)
})
