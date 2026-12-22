/**
 * Spike 558 core: ledger-range planning and reorg guard for a getEvents indexer.
 * Pure: no network, no storage. The caller supplies the chain view.
 */

export type LedgerRange = { from: number; to: number }
export type Checkpoint = { ledger: number; hash: string }

export class ReorgTooDeepError extends Error {
  constructor(readonly depth: number) {
    super(`Reorg deeper than ${depth} ledgers; refusing to rewind automatically`)
    this.name = "ReorgTooDeepError"
  }
}

/** Splits the inclusive range [start, end] into chunks of at most `chunk` ledgers. */
export function planBackfill(start: number, end: number, chunk: number): LedgerRange[] {
  if (!Number.isInteger(start) || !Number.isInteger(end) || !Number.isInteger(chunk)) {
    throw new RangeError("start, end and chunk must be integers")
  }
  if (chunk < 1) throw new RangeError("chunk must be at least 1")
  if (start < 1 || end < start) throw new RangeError("require 1 <= start <= end")
  const ranges: LedgerRange[] = []
  for (let from = start; from <= end; from += chunk) {
    ranges.push({ from, to: Math.min(from + chunk - 1, end) })
  }
  return ranges
}

/**
 * Finds where to rewind a checkpoint after a reorg. `chainHashAt` returns the hash the chain
 * currently has at a ledger. If the checkpoint still matches, returns null (no rewind).
 * Otherwise walks back until a matching ledger is found, and returns that checkpoint.
 * Throws ReorgTooDeepError past `maxDepth`, so a deep reorg is a human decision.
 */
export function findRewindCheckpoint(
  stored: Checkpoint,
  chainHashAt: (ledger: number) => string | undefined,
  maxDepth = 100,
): Checkpoint | null {
  if (chainHashAt(stored.ledger) === stored.hash) return null
  for (let depth = 1; depth <= maxDepth; depth++) {
    const ledger = stored.ledger - depth
    if (ledger < 1) break
    const hash = chainHashAt(ledger)
    if (hash !== undefined && hash !== null) {
      return { ledger, hash }
    }
  }
  throw new ReorgTooDeepError(maxDepth)
}

/** Advances a cursor only forward. A stale or equal page never moves it back. */
export function advanceCheckpoint(current: Checkpoint | null, next: Checkpoint): Checkpoint {
  if (current && next.ledger < current.ledger) return current
  return next
}
