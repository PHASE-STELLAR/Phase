export type ReflectorPrice = { asset: string; price: bigint; timestamp: number; decimals: number }
export class ReflectorOracleError extends Error { code: string; constructor(code:string,msg:string){super(msg);this.code=code} }

export function isStalePrice(tsSeconds: number, maxAgeSecs: number, nowMs = Date.now()): boolean {
  return nowMs/1000 - tsSeconds > maxAgeSecs
}

export function normalizeReflectorPrice(raw: { price: bigint | number | string; timestamp: number | bigint; decimals?: number }, asset: string): ReflectorPrice {
  const price = BigInt(raw.price as any)
  const timestamp = Number(raw.timestamp)
  const decimals = Number(raw.decimals ?? 14)
  if (!Number.isFinite(timestamp) || timestamp <= 0) throw new ReflectorOracleError("BAD_TIMESTAMP","Invalid oracle timestamp")
  return { asset, price, timestamp, decimals }
}

export function priceWithinBand(poolPrice: number, oraclePrice: number, maxDivergenceBps: number): boolean {
  if (oraclePrice <= 0) return false
  const diffBps = Math.abs(poolPrice - oraclePrice) / oraclePrice * 10_000
  return diffBps <= maxDivergenceBps
}
