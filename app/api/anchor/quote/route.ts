import { NextResponse } from "next/server"
import { discoverAnchorQuoteServer, getSep38Info, postSep38Quote, assertQuoteNotExpired } from "@/lib/stellar/sep38-rfq"

function allowlist() {
  return (process.env.SEP_ANCHOR_ALLOWLIST || "").split(/[\s,]+/).filter(Boolean)
}

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url)
  const toml = searchParams.get("toml")
  if (!toml) return NextResponse.json({ error: "toml required" }, { status: 400 })
  try {
    const server = await discoverAnchorQuoteServer(toml, allowlist())
    const info = await getSep38Info(server, allowlist())
    return NextResponse.json({ server, info })
  } catch (e: any) {
    return NextResponse.json({ error: e?.code || "QUOTE_ERROR", message: e?.message || String(e) }, { status: 400 })
  }
}

export async function POST(req: Request) {
  try {
    const body = await req.json()
    const { quoteServer, bearerToken, quoteRequest } = body || {}
    if (!quoteServer || !bearerToken) return NextResponse.json({ error: "quoteServer and bearerToken required" }, { status: 400 })
    const quote = await postSep38Quote(String(quoteServer), quoteRequest || {}, String(bearerToken), allowlist())
    assertQuoteNotExpired(quote)
    return NextResponse.json({ quote })
  } catch (e: any) {
    const code = e?.code || "QUOTE_ERROR"
    const status = code === "QUOTE_EXPIRED" ? 409 : 400
    return NextResponse.json({ error: code, message: e?.message || String(e) }, { status })
  }
}
