import { describe, expect, it } from "vitest"
import * as Y from "yjs"

const EDITORS = 50

describe("signal CRDT spike", () => {
  it("merges 50 concurrent edits without dropping any unique insertion", () => {
    const server = new Y.Doc()
    const serverText = server.getText("body")
    serverText.insert(0, "base")
    const baseline = Y.encodeStateAsUpdate(server)
    const updates: Uint8Array[] = []

    for (let index = 0; index < EDITORS; index += 1) {
      const client = new Y.Doc()
      Y.applyUpdate(client, baseline)
      client.getText("body").insert(4, `<${index}>`)
      updates.push(Y.encodeStateAsUpdate(client, Y.encodeStateVector(server)))
      client.destroy()
    }
    for (const update of updates) Y.applyUpdate(server, update)

    const merged = serverText.toString()
    for (let index = 0; index < EDITORS; index += 1) expect(merged).toContain(`<${index}>`)
    expect(merged.match(/<\d+>/g)).toHaveLength(EDITORS)
    server.destroy()
  })

  it("demonstrates last-write-wins drops concurrent independent edits", () => {
    const base = { body: "base" }
    const concurrentWrites = Array.from({ length: EDITORS }, (_, index) => ({
      ...base,
      body: `${base.body}<${index}>`,
    }))
    const lwwResult = concurrentWrites.at(-1)!
    const retained = Array.from({ length: EDITORS }, (_, index) => `<${index}>`)
      .filter((edit) => lwwResult.body.includes(edit)).length

    expect(retained).toBe(1)
    expect((EDITORS - retained) / EDITORS).toBe(0.98)
  })

  it("merges concurrent reaction toggles as independent wallet keys", () => {
    const base = new Y.Doc()
    const state = base.getMap<boolean>("reactions")
    const baseline = Y.encodeStateAsUpdate(base)
    const updates: Uint8Array[] = []

    for (let index = 0; index < EDITORS; index += 1) {
      const client = new Y.Doc()
      Y.applyUpdate(client, baseline)
      client.getMap<boolean>("reactions").set(`wallet-${index}`, true)
      updates.push(Y.encodeStateAsUpdate(client))
      client.destroy()
    }
    for (const update of updates) Y.applyUpdate(base, update)

    expect(state.size).toBe(EDITORS)
    expect([...state.values()].every(Boolean)).toBe(true)
    base.destroy()
  })
})