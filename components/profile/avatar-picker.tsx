"use client"

import { useEffect, useRef } from "react"

type NftItem = { tokenId: number; name: string; image?: string; collectionId?: number }

export function AvatarPicker({ open, items, selectedTokenId, saving, chooseText, resetText, onSelect, onClose }: {
  open: boolean
  items: NftItem[]
  selectedTokenId?: number
  saving: boolean
  chooseText: string
  resetText: string
  onSelect: (tokenId: number | null) => void
  onClose: () => void
}) {
  const selectorRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!open) return
    function handleClickOutside(event: MouseEvent) {
      if (selectorRef.current && !selectorRef.current.contains(event.target as Node)) onClose()
    }
    document.addEventListener("mousedown", handleClickOutside)
    return () => document.removeEventListener("mousedown", handleClickOutside)
  }, [open, onClose])

  if (!open || items.length === 0) return null
  return (
    <div ref={selectorRef} className="px-5 py-3 border-b border-violet-800/20 bg-violet-950/20">
      <p className="font-mono text-[10px] text-violet-400 mb-2">{chooseText}</p>
      <div className="grid grid-cols-4 gap-2">
        {items.map((nft) => {
          const selected = selectedTokenId === nft.tokenId
          return <button key={nft.tokenId} type="button" onClick={() => onSelect(nft.tokenId)} disabled={saving} className={`aspect-square overflow-hidden border-2 transition-colors ${selected ? "border-[#7c3aed]" : "border-zinc-800 hover:border-violet-700/50"}`}>
            {nft.image ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={nft.image} alt={nft.name} className="h-full w-full object-cover" />
            ) : <div className="h-full w-full flex items-center justify-center bg-zinc-900"><span className="font-mono text-[8px] text-zinc-700">#{nft.tokenId}</span></div>}
          </button>
        })}
      </div>
      <div className="flex justify-center mt-3"><button type="button" onClick={() => onSelect(null)} disabled={saving || selectedTokenId === undefined} className="font-mono text-[8px] uppercase tracking-widest text-zinc-600 hover:text-violet-400 transition-colors disabled:opacity-50">{resetText}</button></div>
    </div>
  )
}
