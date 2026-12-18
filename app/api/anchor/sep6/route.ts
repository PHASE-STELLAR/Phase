import { NextResponse } from "next/server"
import { getSep06Info, getSep06Transaction } from "@/lib/stellar/sep06-transfer"

function allowlist() {
  return (process.env.SEP_ANCHOR_ALLOWLIST || "").split(/[\s,]+/).filter(Boolean)
}

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url)
  const transferServer = searchParams.get("transferServer")
  const id = searchParams.get("id")
  const bearer = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || ""
  if (!transferServer) return NextResponse.json({ error: "transferServer required" }, { status: 400 })
  try {
    if (id) {
      if (!bearer) return NextResponse.json({ error: "bearer token required" }, { status: 401 })
      const tx = await getSep06Transaction(transferServer, id, bearer, allowlist())
      return NextResponse.json(tx)
    }
    const info = await getSep06Info(transferServer, allowlist())
    return NextResponse.json({ info })
  } catch (e: any) {
    return NextResponse.json({ error: e?.code || "SEP6_ERROR", message: e?.message || String(e) }, { status: 400 })
  }
}
