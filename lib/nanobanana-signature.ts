import { createHmac, timingSafeEqual } from "node:crypto"

/**
 * Verifies a NanoBanana webhook HMAC-SHA256 signature over the raw body.
 *
 * Fail-closed: a missing or blank secret rejects every request. The previous
 * behaviour accepted unsigned callbacks when the secret was unset.
 * Header format: `x-nanobanana-signature: sha256=<hex>` (prefix optional).
 */
export function verifyNanobananaSignature(
  secret: string | null | undefined,
  rawBody: string,
  signatureHeader: string | null | undefined,
): boolean {
  const key = secret?.trim()
  if (!key) return false
  if (!signatureHeader) return false

  const receivedHex = signatureHeader.startsWith("sha256=")
    ? signatureHeader.slice(7)
    : signatureHeader

  if (!/^[0-9a-fA-F]{64}$/.test(receivedHex)) return false

  const expected = createHmac("sha256", key).update(rawBody, "utf8").digest()
  try {
    return timingSafeEqual(Buffer.from(receivedHex, "hex"), expected)
  } catch {
    return false
  }
}
