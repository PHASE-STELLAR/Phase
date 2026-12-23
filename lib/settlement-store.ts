import { promises as fs } from 'node:fs'
import path from 'path'
import { x402InvoiceNullifier, type CanonicalX402Invoice } from '@/lib/x402-protocol'

const STORE_PATH = process.env.SETTLEMENT_STORE_PATH || path.join(process.cwd(), '.data', 'used-settlements.json')
const LOCK_PATH = `${STORE_PATH}.lock`

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

async function acquireLock(timeoutMs = 5000): Promise<void> {
  const start = Date.now()
  while (true) {
    try {
      const handle = await fs.open(LOCK_PATH, 'wx')
      await handle.write('locked')
      await handle.close()
      return
    } catch (err: any) {
      if (err.code !== 'EEXIST') throw err
      if (Date.now() - start > timeoutMs) throw new Error('Settlement store lock timeout')
      await wait(20)
    }
  }
}

async function releaseLock(): Promise<void> {
  try {
    await fs.unlink(LOCK_PATH)
  } catch (err: any) {
    if (err.code !== 'ENOENT') throw err
  }
}

async function readStore(): Promise<Record<string, string>> {
  try {
    const raw = await fs.readFile(STORE_PATH, 'utf8')
    return JSON.parse(raw) as Record<string, string>
  } catch (err: any) {
    if (err.code === 'ENOENT') return {}
    throw err
  }
}

async function writeStore(store: Record<string, string>): Promise<void> {
  const dir = path.dirname(STORE_PATH)
  await fs.mkdir(dir, { recursive: true })
  const tmpPath = `${STORE_PATH}.tmp-${Date.now()}`
  await fs.writeFile(tmpPath, JSON.stringify(store, null, 2))
  await fs.rename(tmpPath, STORE_PATH)
}

async function withLock<T>(fn: () => Promise<T>): Promise<T> {
  await acquireLock()
  try {
    return await fn()
  } finally {
    await releaseLock()
  }
}

export async function isSettlementUsed(txHash: string): Promise<boolean> {
  const store = await readStore()
  return Boolean(store[txHash])
}

export async function markSettlementUsedIfUnused(txHash: string): Promise<boolean> {
  return withLock(async () => {
    const store = await readStore()
    if (store[txHash]) return false
    store[txHash] = new Date().toISOString()
    await writeStore(store)
    return true
  })
}

export type X402NullifierClaim =
  | { claimed: true; status: 'pending' }
  | { claimed: false; status: 'pending' | 'settled'; txHash?: string; conflictingTx?: boolean }

/** Atomically reserve the canonical invoice digest before the on-chain boundary. */
export async function claimX402Settlement(invoice: CanonicalX402Invoice, txHash?: string): Promise<X402NullifierClaim> {
  if (txHash && !/^[a-fA-F0-9]{64}$/.test(txHash)) throw new Error('Invalid settlement transaction hash')
  const key = `x402:v1:${x402InvoiceNullifier(invoice)}`
  return withLock(async () => {
    const store = await readStore()
    const current = store[key]
    if (current?.startsWith('x402:settled:')) {
      return { claimed: false, status: 'settled', txHash: current.slice('x402:settled:'.length) }
    }
    if (current?.startsWith('x402:pending:')) {
      const savedHash = /:([a-fA-F0-9]{64})$/.exec(current)?.[1]
      if (txHash && savedHash && txHash !== savedHash) return { claimed: false, status: 'pending', txHash: savedHash, conflictingTx: true }
      if (txHash && !savedHash) store[key] = `${current}:${txHash}`
      if (txHash && !savedHash) await writeStore(store)
      return { claimed: false, status: 'pending', txHash: savedHash ?? txHash }
    }
    store[key] = `x402:pending:${new Date().toISOString()}${txHash ? `:${txHash}` : ''}`
    await writeStore(store)
    return { claimed: true, status: 'pending' }
  })
}

/** Mark completion only after authoritative chain confirmation; retry cannot recount success. */
export async function markX402SettlementConfirmed(invoice: CanonicalX402Invoice, txHash: string): Promise<boolean> {
  if (!/^[a-fA-F0-9]{64}$/.test(txHash)) throw new Error('Invalid settlement transaction hash')
  const key = `x402:v1:${x402InvoiceNullifier(invoice)}`
  return withLock(async () => {
    const store = await readStore()
    const current = store[key]
    if (current?.startsWith('x402:settled:')) return current === `x402:settled:${txHash}`
    if (!current?.startsWith('x402:pending:')) return false
    store[key] = `x402:settled:${txHash}`
    await writeStore(store)
    return true
  })
}

/** Release only after an authoritative rejection proves no settlement could have landed. */
export async function releaseX402SettlementAfterDefinitiveFailure(invoice: CanonicalX402Invoice): Promise<boolean> {
  const key = `x402:v1:${x402InvoiceNullifier(invoice)}`
  return withLock(async () => {
    const store = await readStore()
    if (!store[key]?.startsWith('x402:pending:')) return false
    delete store[key]
    await writeStore(store)
    return true
  })
}

export async function getX402SettlementState(invoice: CanonicalX402Invoice): Promise<{ state: 'unused' | 'pending' | 'settled'; txHash?: string }> {
  const key = `x402:v1:${x402InvoiceNullifier(invoice)}`
  return withLock(async () => {
    const value = (await readStore())[key]
    if (value?.startsWith('x402:settled:')) return { state: 'settled', txHash: value.slice('x402:settled:'.length) }
    if (value?.startsWith('x402:pending:')) return { state: 'pending', txHash: /:([a-fA-F0-9]{64})$/.exec(value)?.[1] }
    return { state: 'unused' }
  })
}

// ── Spikes 672-675 (flag-gated): namespaced idempotency keys ──
// Base txHash dedup (markSettlementUsedIfUnused) is unchanged; these pure key builders let
// drop-ticket redemption and dutch quotes reuse the same replay-safe pattern.
export function dropTicketIdempotencyKey(collectionId: number, wallet: string): string {
  return `drop:${collectionId}:${wallet.toUpperCase()}`;
}
export function dutchQuoteIdempotencyKey(listingId: string, quotedAt: number): string {
  return `dutch:${listingId}:${quotedAt}`;
}