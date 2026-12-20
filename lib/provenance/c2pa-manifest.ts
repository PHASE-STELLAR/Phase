import crypto from "node:crypto"

export type C2paClaim = {
  assetHashHex: string
  promptDigestHex: string
  modelId: string
  creator: string
  txHash?: string
  tokenId?: string
  createdAt: string
}

export function sha256Hex(buf: Buffer | string) {
  return crypto.createHash("sha256").update(buf).digest("hex")
}

export function signC2paClaim(claim: C2paClaim, privateKeyPem: string) {
  const payload = JSON.stringify(claim)
  const sig = crypto.sign(null, Buffer.from(payload), privateKeyPem)
  return { claim, alg: "Ed25519", signatureB64: sig.toString("base64") }
}

export function verifyC2paClaim(manifest: { claim: C2paClaim; signatureB64: string }, publicKeyPem: string) {
  const payload = JSON.stringify(manifest.claim)
  return crypto.verify(null, Buffer.from(payload), publicKeyPem, Buffer.from(manifest.signatureB64, "base64"))
}
