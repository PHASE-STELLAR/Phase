import { NextRequest, NextResponse } from "next/server"
import { handleMcpRequest, isMcpServerEnabled, listMcpTools } from "@/lib/mcp-server"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

function disabled() {
  return NextResponse.json({ error: "MCP_DISABLED" }, { status: 404 })
}

/** Unauthenticated metadata would reveal nothing useful; discovery uses `tools/list` over POST. */
export async function GET(request: NextRequest) {
  if (!isMcpServerEnabled()) return disabled()
  const res = await handleMcpRequest(
    new Request(request.url, {
      method: "POST",
      headers: request.headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
  )
  return NextResponse.json(res.body, { status: res.status, headers: res.headers })
}

export async function POST(request: NextRequest) {
  if (!isMcpServerEnabled()) return disabled()
  const res = await handleMcpRequest(request)
  return NextResponse.json(res.body, { status: res.status, headers: { "Cache-Control": "no-store", ...res.headers } })
}
