"use client"

import { useCallback, useEffect, useState } from "react"
import { WebsocketProvider } from "y-websocket"
import * as Y from "yjs"

export type SignalCrdtState = {
  text: string
  synced: boolean
  connected: boolean
  replaceText: (nextText: string) => void
}

function replaceWithMinimalDiff(target: Y.Text, nextText: string): void {
  const current = target.toString()
  if (current === nextText) return

  let prefix = 0
  while (prefix < current.length && prefix < nextText.length && current[prefix] === nextText[prefix]) prefix += 1
  let suffix = 0
  while (
    suffix < current.length - prefix &&
    suffix < nextText.length - prefix &&
    current[current.length - 1 - suffix] === nextText[nextText.length - 1 - suffix]
  ) suffix += 1

  const startedAt = performance.now()
  target.doc?.transact(() => {
    target.delete(prefix, current.length - prefix - suffix)
    target.insert(prefix, nextText.slice(prefix, nextText.length - suffix))
  })
  console.info(JSON.stringify({
    metric: "crdt_merge_latency_ms",
    value: performance.now() - startedAt,
    timestamp: new Date().toISOString(),
  }))
}

export function useSignalCRDT(room: string, websocketUrl: string, initialText = ""): SignalCrdtState {
  const [text, setText] = useState(initialText)
  const [synced, setSynced] = useState(false)
  const [connected, setConnected] = useState(false)
  const [replaceText, setReplaceText] = useState<SignalCrdtState["replaceText"]>(() => () => undefined)

  useEffect(() => {
    if (!websocketUrl) {
      setText(initialText)
      setSynced(false)
      setConnected(false)
      setReplaceText(() => () => undefined)
      return
    }

    const doc = new Y.Doc()
    const sharedText = doc.getText("body")
    const provider = new WebsocketProvider(websocketUrl, room, doc, { connect: true })
    const syncListener = (isSynced: boolean) => {
      setSynced(isSynced)
      if (isSynced) setText(sharedText.toString())
    }
    const statusListener = ({ status }: { status: "connected" | "disconnected" | "connecting" }) => {
      setConnected(status === "connected")
    }
    const textListener = () => setText(sharedText.toString())
    sharedText.observe(textListener)
    provider.on("sync", syncListener)
    provider.on("status", statusListener)
    setReplaceText(() => (nextText: string) => replaceWithMinimalDiff(sharedText, nextText))

    return () => {
      sharedText.unobserve(textListener)
      provider.off("sync", syncListener)
      provider.off("status", statusListener)
      provider.destroy()
      doc.destroy()
    }
  }, [initialText, room, websocketUrl])

  const updateText = useCallback((nextText: string) => replaceText(nextText), [replaceText])
  return { text, synced, connected, replaceText: updateText }
}