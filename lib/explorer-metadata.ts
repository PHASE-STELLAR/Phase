import { createHash } from "node:crypto"
import { Address, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk"
import { z } from "zod"
import { isFeatureEnabled } from "@/lib/feature-flags"

export const EXPLORER_METADATA_TTL_MS = 60_000
export const EXPLORER_METADATA_STALE_MAX_MS = 300_000
export const EXPLORER_ADAPTER_TIMEOUT_MS = 3_000

export const ExplorerMetadataSchema = z.object({
  collectionId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  name: z.string().min(1).refine((value) => Buffer.byteLength(value, "utf8") <= 256),
  externalUrl: z.string().min(1).refine((value) => Buffer.byteLength(value, "utf8") <= 1024),
  verified: z.boolean(),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  fetchedAt: z.number().int().nonnegative(),
})

export type ExplorerMetadataRecord = z.infer<typeof ExplorerMetadataSchema>

export type ExplorerMetadataStatus =
  | "disabled"
  | "verified"
  | "mismatch"
  | "unverified"
  | "stale"
  | "unavailable"

export type ExplorerMetadataResult = {
  status: ExplorerMetadataStatus
  showVerifiedBadge: boolean
  stale: boolean
  metadata: ExplorerMetadataRecord | null
  error?: string
}

export type ExplorerMetadataAdapter = (
  collectionId: number,
  signal: AbortSignal,
) => Promise<Omit<ExplorerMetadataRecord, "digest" | "fetchedAt"> & { digest?: string }>

type CacheEntry = {
  metadata: ExplorerMetadataRecord
  fetchedAt: number
}

const metadataCache = new Map<number, CacheEntry>()

export function clearExplorerMetadataCacheForTests(): void {
  metadataCache.clear()
}


function u32be(value: number): Buffer {
  const out = Buffer.alloc(4)
  out.writeUInt32BE(value)
  return out
}

function u64be(value: bigint): Buffer {
  const out = Buffer.alloc(8)
  out.writeBigUInt64BE(value)
  return out
}

export function computeExplorerMetadataDigest(input: {
  collectionId: number
  name: string
  externalUrl: string
}): string {
  if (!Number.isSafeInteger(input.collectionId) || input.collectionId <= 0) {
    throw new Error("collectionId must be a positive safe integer.")
  }
  const encoder = new TextEncoder()
  const name = encoder.encode(input.name)
  const url = encoder.encode(input.externalUrl)
  if (name.length === 0 || name.length > 256 || url.length > 1024) {
    throw new Error("Metadata name or URL exceeds the contract byte limit.")
  }
  const canonical = Buffer.concat([
    u64be(BigInt(input.collectionId)),
    u32be(name.length),
    Buffer.from(name),
    u32be(url.length),
    Buffer.from(url),
  ])
  return createHash("sha256").update(canonical).digest("hex")
}

async function defaultSorobanExplorerAdapter(
  collectionId: number,
  signal: AbortSignal,
): Promise<Omit<ExplorerMetadataRecord, "fetchedAt">> {
  const rpcUrl = process.env.SOROBAN_RPC_URL?.trim() || "https://soroban-testnet.stellar.org"
  const contractId = process.env.PHASE_EXPLORER_METADATA_CONTRACT_ID?.trim()
  if (!contractId) throw new Error("EXPLORER_CONTRACT_UNCONFIGURED")

  // Rust DataKey::CollectionMetadata(u64) encodes as a contracttype enum Vec:
  // [Symbol("CollectionMetadata"), U64(collectionId)].
  const key = xdr.ScVal.scvVec(new xdr.ScVec([
    xdr.ScVal.scvSymbol("CollectionMetadata"),
    nativeToScVal(BigInt(collectionId), { type: "u64" }),
  ]))
  const ledgerKey = xdr.LedgerKey.contractData(new xdr.LedgerKeyContractData({
    contract: new Address(contractId).toScAddress(),
    key,
    durability: xdr.ContractDataDurability.persistent(),
  }))

  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: `explorer-meta-${collectionId}`,
      method: "getLedgerEntries",
      params: { keys: [ledgerKey.toXDR("base64")] },
    }),
    signal,
  })
  if (!response.ok) throw new Error(`EXPLORER_RPC_HTTP_${response.status}`)

  const payload = await response.json() as {
    error?: { message?: string }
    result?: { entries?: Array<{ xdr: string }> }
  }
  if (payload.error) throw new Error(payload.error.message || "EXPLORER_RPC_ERROR")
  const entryXdr = payload.result?.entries?.[0]?.xdr
  if (!entryXdr) throw new Error("EXPLORER_METADATA_NOT_FOUND")

  const ledgerEntry = xdr.LedgerEntry.fromXDR(entryXdr, "base64")
  if (ledgerEntry.data().switch() !== xdr.LedgerEntryType.contractData()) {
    throw new Error("EXPLORER_METADATA_INVALID_LEDGER_ENTRY")
  }
  const raw = scValToNative(ledgerEntry.data().contractData().val()) as Record<string, unknown>
  const name = raw.collection_name
  const externalUrl = raw.external_url
  const verified = raw.verified
  const digestBytes = raw.metadata_digest
  if (typeof name !== "string" || typeof externalUrl !== "string" ||
      typeof verified !== "boolean" || !(digestBytes instanceof Uint8Array) ||
      digestBytes.length !== 32) {
    throw new Error("EXPLORER_METADATA_INVALID_RECORD")
  }

  return {
    collectionId,
    name,
    externalUrl,
    verified,
    digest: Buffer.from(digestBytes).toString("hex"),
  }
}

function evaluateMetadataMatch(
  metadata: ExplorerMetadataRecord,
  committedDigest?: string,
): ExplorerMetadataResult {
  if (committedDigest && metadata.digest !== committedDigest) {
    return {
      status: "mismatch",
      showVerifiedBadge: false,
      stale: false,
      metadata,
    }
  }
  if (!metadata.verified) {
    return {
      status: "unverified",
      showVerifiedBadge: false,
      stale: false,
      metadata,
    }
  }
  return {
    status: "verified",
    showVerifiedBadge: true,
    stale: false,
    metadata,
  }
}

export async function fetchExplorerMetadata(
  collectionId: number,
  committedDigest?: string,
  options?: {
    adapter?: ExplorerMetadataAdapter
    ttlMs?: number
    staleMaxMs?: number
    timeoutMs?: number
    now?: number
  },
): Promise<ExplorerMetadataResult> {
  if (!isFeatureEnabled("phase-250")) {
    return {
      status: "disabled",
      showVerifiedBadge: false,
      stale: false,
      metadata: null,
    }
  }

  const now = options?.now ?? Date.now()
  const ttlMs = options?.ttlMs ?? EXPLORER_METADATA_TTL_MS
  const staleMaxMs = options?.staleMaxMs ?? EXPLORER_METADATA_STALE_MAX_MS
  const timeoutMs = options?.timeoutMs ?? EXPLORER_ADAPTER_TIMEOUT_MS
  const adapter = options?.adapter ?? defaultSorobanExplorerAdapter

  const cached = metadataCache.get(collectionId)
  if (cached && now - cached.fetchedAt < ttlMs) {
    return evaluateMetadataMatch(cached.metadata, committedDigest)
  }

  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const raw = await Promise.race([
      adapter(collectionId, controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort()
          reject(new Error("EXPLORER_ADAPTER_TIMEOUT"))
        }, timeoutMs)
      }),
    ])

    const computedDigest =
      raw.digest ??
      computeExplorerMetadataDigest({
        collectionId: raw.collectionId,
        name: raw.name,
        externalUrl: raw.externalUrl,
      })

    const parsed = ExplorerMetadataSchema.parse({
      collectionId: raw.collectionId,
      name: raw.name,
      externalUrl: raw.externalUrl,
      verified: raw.verified,
      digest: computedDigest,
      fetchedAt: now,
    })

    metadataCache.set(collectionId, { metadata: parsed, fetchedAt: now })
    return evaluateMetadataMatch(parsed, committedDigest)
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err)
    if (cached && now - cached.fetchedAt <= staleMaxMs) {
      return {
        status: "stale",
        showVerifiedBadge: false,
        stale: true,
        metadata: cached.metadata,
        error,
      }
    }
    return {
      status: "unavailable",
      showVerifiedBadge: false,
      stale: false,
      metadata: null,
      error,
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
