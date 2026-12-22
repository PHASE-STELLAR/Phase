import { describe, it, vi } from "vitest"
/**
 * phase-92: push notifications for replies and mentions — tests
 * Run: npx vitest run tests/push-notifications.test.ts
 */
import assert from "node:assert/strict"

import {
  PushNotificationError,
  dispatchPushNotification,
  extractMentionedWallets,
  getPushSubscriptions,
  isPhase92Enabled,
  subscribeToPush,
  unsubscribeFromPush,
} from "@/lib/push-notifications"

vi.hoisted(() => {
  process.env.NEXT_PUBLIC_FEATURE_PHASE_92 = "1"
  process.env.FEATURE_PHASE_92 = "1"
})

const WALLET_A = "GA" + "A".repeat(54)
const WALLET_B = "GB" + "B".repeat(53) + "A"

async function testFlagEnabled() {
  assert.equal(isPhase92Enabled(), true)
  console.log("✓ flag enabled via env")
}

async function testSubscribeAndList() {
  await subscribeToPush({
    wallet: WALLET_A,
    endpoint: "https://push.example.com/ep1",
    keys: { p256dh: "k1", auth: "a1" },
  })
  const subs = await getPushSubscriptions(WALLET_A)
  assert.equal(subs.length, 1)
  assert.equal(subs[0]?.endpoint, "https://push.example.com/ep1")
  console.log("✓ subscribe and list")
}

async function testDedupeByEndpoint() {
  await subscribeToPush({
    wallet: WALLET_A,
    endpoint: "https://push.example.com/ep1",
    keys: { p256dh: "k1-updated", auth: "a1" },
  })
  const subs = await getPushSubscriptions(WALLET_A)
  assert.equal(subs.length, 1)
  assert.equal(subs[0]?.keys.p256dh, "k1-updated")
  console.log("✓ re-subscribing same endpoint dedupes")
}

async function testUnsubscribe() {
  await unsubscribeFromPush(WALLET_A, "https://push.example.com/ep1")
  const subs = await getPushSubscriptions(WALLET_A)
  assert.equal(subs.length, 0)
  console.log("✓ unsubscribe removes endpoint")
}

async function testUnsubscribeNotFound() {
  let threw = false
  try {
    await unsubscribeFromPush(WALLET_B, "https://push.example.com/missing")
  } catch (e) {
    threw = e instanceof PushNotificationError && e.code === "NOT_FOUND"
  }
  assert.equal(threw, true)
  console.log("✓ unsubscribe of unknown endpoint throws NOT_FOUND")
}

async function testExtractMentions() {
  const text = `hey @${WALLET_A} and @${WALLET_B}, check this out! not-a-mention@nope`
  const mentions = extractMentionedWallets(text)
  assert.deepEqual(mentions.sort(), [WALLET_A, WALLET_B].sort())
  console.log("✓ extractMentionedWallets finds valid G-address mentions")
}

async function testExtractMentionsNoDuplicates() {
  const text = `@${WALLET_A} @${WALLET_A}`
  const mentions = extractMentionedWallets(text)
  assert.deepEqual(mentions, [WALLET_A])
  console.log("✓ duplicate mentions deduped")
}

async function testFlagDisabledBlocksSubscribe() {
  delete process.env.NEXT_PUBLIC_FEATURE_PHASE_92
  delete process.env.FEATURE_PHASE_92
  let threw = false
  try {
    await subscribeToPush({ wallet: WALLET_A, endpoint: "https://push.example.com/ep2", keys: { p256dh: "k", auth: "a" } })
  } catch (e) {
    threw = e instanceof PushNotificationError && e.code === "FLAG_DISABLED"
  }
  assert.equal(threw, true)
  process.env.NEXT_PUBLIC_FEATURE_PHASE_92 = "1"
  process.env.FEATURE_PHASE_92 = "1"
  console.log("✓ subscribe blocked when phase-92 flag disabled")
}

async function testBurstDedupe() {
  process.env.NEXT_PUBLIC_FEATURE_PHASE_252 = "1"
  process.env.FEATURE_PHASE_252 = "1"
  await subscribeToPush({
    wallet: WALLET_A,
    endpoint: "https://push.example.com/burst-test",
    keys: { p256dh: "k1", auth: "a1" },
  })
  const origFetch = globalThis.fetch
  let deliveries = 0
  globalThis.fetch = (async () => {
    deliveries++
    return new Response("ok", { status: 200 })
  }) as typeof fetch
  try {
    await Promise.all(
      Array.from({ length: 10 }, () =>
        dispatchPushNotification(WALLET_A, "mention", { id: "sig-burst" }, { eventId: "burst-1" }),
      ),
    )
    assert.equal(deliveries, 1)
  } finally {
    globalThis.fetch = origFetch
    delete process.env.NEXT_PUBLIC_FEATURE_PHASE_252
    delete process.env.FEATURE_PHASE_252
  }
  console.log("✓ burst dispatch produces one notification per event (phase-252)")
}

describe("push-notifications", () => {
  it("flag enabled", testFlagEnabled)
  it("subscribe and list", testSubscribeAndList)
  it("dedupe by endpoint", testDedupeByEndpoint)
  it("unsubscribe", testUnsubscribe)
  it("unsubscribe not found", testUnsubscribeNotFound)
  it("extract mentions", testExtractMentions)
  it("extract mentions no duplicates", testExtractMentionsNoDuplicates)
  it("flag disabled blocks subscribe", testFlagDisabledBlocksSubscribe)
  it("burst dedupe", testBurstDedupe)
})
