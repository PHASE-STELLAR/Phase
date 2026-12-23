const [transactionHash, submittedAtRaw, horizonUrl = "https://horizon-testnet.stellar.org"] = process.argv.slice(2)

if (!transactionHash || !submittedAtRaw || !/^https:\/\//.test(horizonUrl)) {
  console.error("Usage: npx tsx scripts/benchmark-horizon-visibility.ts <transaction-hash> <submitted-at-ms> [https-horizon-url]")
  process.exit(2)
}

const submittedAt = Number(submittedAtRaw)
if (!Number.isSafeInteger(submittedAt) || submittedAt <= 0 || submittedAt > Date.now()) {
  console.error("submitted-at-ms must be a positive Unix timestamp in milliseconds")
  process.exit(2)
}

const startedAt = Date.now()
const deadline = startedAt + 60_000
const endpoint = `${horizonUrl.replace(/\/$/, "")}/transactions/${encodeURIComponent(transactionHash)}`
let observed = false

while (Date.now() < deadline) {
  const pollStartedAt = Date.now()
  try {
    const response = await fetch(endpoint, { signal: AbortSignal.timeout(5_000) })
    if (response.ok) {
      console.log(JSON.stringify({
        metric: "horizon_visibility_lag_ms",
        transactionHash,
        submittedAt,
        observedAt: Date.now(),
        lagMs: Date.now() - submittedAt,
        pollDurationMs: Date.now() - pollStartedAt,
        horizonUrl,
      }))
      observed = true
      break
    }
    if (response.status !== 404 && response.status !== 429 && response.status < 500) {
      throw new Error(`Unexpected Horizon status ${response.status}`)
    }
  } catch (error) {
    if (!(error instanceof Error) || !/timeout|fetch failed|ECONNRESET|ETIMEDOUT/i.test(error.message)) {
      console.error(error instanceof Error ? error.message : String(error))
      process.exit(1)
    }
  }
  await new Promise((resolve) => setTimeout(resolve, 750))
}

if (!observed) {
  console.error(JSON.stringify({
    metric: "horizon_visibility_timeout",
    transactionHash,
    submittedAt,
    observedForMs: Date.now() - startedAt,
    horizonUrl,
  }))
  process.exitCode = 1
}