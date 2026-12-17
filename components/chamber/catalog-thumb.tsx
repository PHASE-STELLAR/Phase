"use client"

import { useState } from "react"
import { ipfsOrHttpsDisplayUrl } from "@/lib/phase-protocol"

type Props = { collectionId: number; uri: string }

export function ChamberCatalogThumb({ collectionId, uri }: Props) {
  const [failed, setFailed] = useState(false)
  const src = ipfsOrHttpsDisplayUrl(uri)
  if (!src || failed) {
    return (
      <span className="px-1 text-center text-[7px] uppercase leading-tight text-muted-foreground/45">
        #{collectionId}
      </span>
    )
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={src}
      alt=""
      loading="lazy"
      decoding="async"
      className="h-full w-full object-cover"
      onError={() => setFailed(true)}
    />
  )
}
