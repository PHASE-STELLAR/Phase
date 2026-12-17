"use client"

import type { RefObject } from "react"

export type ChamberLogLine = { id: number; text: string }

type Props = {
  lines: readonly ChamberLogLine[]
  endRef: RefObject<HTMLDivElement | null>
}

export function ChamberLogStream({ lines, endRef }: Props) {
  return (
    <div role="log" aria-live="polite" className="space-y-1 font-mono text-[10px] leading-relaxed text-emerald-300/90 sm:text-[11px]">
      {lines.map((l) => (
        <p key={l.id} className="break-words">
          {l.text}
        </p>
      ))}
      <div ref={endRef} />
    </div>
  )
}
