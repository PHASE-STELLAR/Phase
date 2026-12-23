import { describe, expect, it } from "vitest"
import { Keypair } from "@stellar/stellar-sdk"
import { NextRequest } from "next/server"
import { PATCH as patchSignal } from "@/app/api/signals/[id]/route"
import { POST as postReply } from "@/app/api/signals/[id]/replies/route"

const wallet = Keypair.random().publicKey()

function post(url: string, body: unknown) {
  return new NextRequest(`https://phase.test${url}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
}

describe("signal mutation preconditions", () => {
  it("requires If-Match before accepting signal edits", async () => {
    const response = await patchSignal(
      post("/api/signals/signal-1", { wallet, title: "Changed title" }),
      { params: Promise.resolve({ id: "signal-1" }) },
    )

    expect(response.status).toBe(428)
    await expect(response.json()).resolves.toMatchObject({ code: "IF_MATCH_REQUIRED" })
  })

  it("requires parent_version before accepting replies", async () => {
    const response = await postReply(
      post("/api/signals/signal-1/replies", {
        wallet,
        signature: "signature",
        body: "A reply",
        timestamp: Date.now(),
      }),
      { params: Promise.resolve({ id: "signal-1" }) },
    )

    expect(response.status).toBe(428)
    await expect(response.json()).resolves.toMatchObject({ code: "PARENT_VERSION_REQUIRED" })
  })
})
