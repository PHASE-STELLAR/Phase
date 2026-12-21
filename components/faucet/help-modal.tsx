"use client"

import { useEffect } from "react"
import { createPortal } from "react-dom"

type HelpCopy = {
  rewardsHelpClose: string
  rewardsHelpModalTitle: string
  rewardsHelpLiqTitle: string
  rewardsHelpLiqBody: string
  rewardsHelpQuestsTitle: string
  rewardsHelpQuestsBody: string
}

export function FaucetHelpModal({ open, copy, onClose }: { open: boolean; copy: HelpCopy; onClose: () => void }) {
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") onClose() }
    window.addEventListener("keydown", onKeyDown)
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = "hidden"
    return () => {
      window.removeEventListener("keydown", onKeyDown)
      document.body.style.overflow = previousOverflow
    }
  }, [open, onClose])

  if (!open || typeof document === "undefined") return null
  return createPortal(
    <div className="fixed inset-0 z-[500] flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-labelledby="liq-rewards-help-title">
      <button type="button" className="absolute inset-0 bg-black/75 backdrop-blur-[2px]" aria-label={copy.rewardsHelpClose} onClick={onClose} />
      <div className="relative max-h-[min(85vh,32rem)] w-full max-w-md overflow-y-auto rounded-lg border border-cyan-500/45 bg-[oklch(0.078_0.022_218)] p-4 shadow-[0_0_48px_rgba(34,211,238,0.12)] sm:p-5">
        <div className="mb-3 flex items-start justify-between gap-3 border-b border-cyan-500/20 pb-3">
          <h2 id="liq-rewards-help-title" className="tactical-phosphor text-left text-sm font-bold uppercase tracking-[0.2em] text-cyan-100">{copy.rewardsHelpModalTitle}</h2>
          <button type="button" onClick={onClose} className="tactical-phosphor shrink-0 rounded border border-cyan-500/40 px-2 py-1 text-[10px] font-semibold uppercase tracking-widest text-cyan-200 hover:border-cyan-300 hover:text-white">{copy.rewardsHelpClose}</button>
        </div>
        <div className="space-y-4 text-[13px] leading-relaxed text-cyan-100/88">
          <div><h3 className="mb-1.5 text-xs font-bold uppercase tracking-[0.18em] text-cyan-300">{copy.rewardsHelpLiqTitle}</h3><p className="whitespace-pre-line text-cyan-100/82">{copy.rewardsHelpLiqBody}</p></div>
          <div><h3 className="mb-1.5 text-xs font-bold uppercase tracking-[0.18em] text-cyan-300">{copy.rewardsHelpQuestsTitle}</h3><p className="whitespace-pre-line text-cyan-100/82">{copy.rewardsHelpQuestsBody}</p></div>
        </div>
      </div>
    </div>,
    document.body,
  )
}
