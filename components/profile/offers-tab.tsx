"use client"

import { useEffect, useState } from "react"

type OfferItem = {
  id: string
  listing_id: string
  buyer_wallet: string
  amount_phaselq: number
  message?: string
  created_at: number
  status: "pending" | "accepted" | "rejected" | "expired"
  expires_at: number
}

type ListingItem = {
  id: string
  token_id: number
  collection_id: number
  seller_wallet: string
  price_phaselq: number
  accepts_offers: boolean
  image?: string
  name?: string
  listed_at: number
  status: "active" | "sold" | "cancelled"
}

export type OffersTabCopy = {
  offersReceived: string
  offersSent: string
  noOffers: string
  accept: string
  reject: string
  offerPending: string
  offerAccepted: string
  offerRejected: string
  offerExpired: string
}

function OfferStatusBadge({ status, t }: { status: OfferItem["status"]; t: OffersTabCopy }) {
  const map: Record<OfferItem["status"], { text: string; color: string }> = {
    pending:  { text: t.offerPending,  color: "#a78bfa" },
    accepted: { text: t.offerAccepted, color: "#0F6E56" },
    rejected: { text: t.offerRejected, color: "#ef4444" },
    expired:  { text: t.offerExpired,  color: "#71717a" },
  }
  const { text, color } = map[status] ?? map.pending
  return (
    <span className="font-mono text-[7px] px-1 py-0.5" style={{ background: `${color}20`, color }}>
      {text}
    </span>
  )
}

export function OffersTab({ address, t }: { address: string; t: OffersTabCopy }) {
  const [received, setReceived] = useState<{ offer: OfferItem; listing: ListingItem }[]>([])
  const [sent, setSent] = useState<{ offer: OfferItem; listing: ListingItem | null }[]>([])
  const [loading, setLoading] = useState(true)
  const [acting, setActing] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setLoading(true)

    // Fetch listings I own + offers on them; plus offers I've sent
    Promise.all([
      fetch(`/api/market?seller=${encodeURIComponent(address)}&status=active`).then((r) => r.json() as Promise<{ listings?: ListingItem[] }>),
      fetch(`/api/market/offers-by-buyer?buyer=${encodeURIComponent(address)}`).then((r) => r.json() as Promise<{ offers?: OfferItem[] }>).catch(() => ({ offers: [] })),
    ])
      .then(async ([listingsData, sentData]) => {
        if (cancelled) return
        const myListings = listingsData.listings ?? []
        // For each listing, fetch its offers
        const withOffers = await Promise.all(
          myListings.map(async (listing) => {
            try {
              const res = await fetch(`/api/market/${listing.id}/offers`)
              const data = (await res.json()) as { offers?: OfferItem[] }
              return (data.offers ?? []).map((offer) => ({ offer, listing }))
            } catch { return [] }
          }),
        )
        if (cancelled) return
        setReceived(withOffers.flat())

        // Sent offers — need listing info for each
        const sentOffers = sentData.offers ?? []
        const sentWithListings = await Promise.all(
          sentOffers.map(async (offer) => {
            try {
              const res = await fetch(`/api/market/${offer.listing_id}`)
              if (!res.ok) return { offer, listing: null }
              const data = (await res.json()) as { listing?: ListingItem }
              return { offer, listing: data.listing ?? null }
            } catch { return { offer, listing: null } }
          }),
        )
        if (cancelled) return
        setSent(sentWithListings)
      })
      .catch(() => { /* silent */ })
      .finally(() => { if (!cancelled) setLoading(false) })

    return () => { cancelled = true }
  }, [address])

  async function handleAction(offerId: string, listingId: string, action: "accept" | "reject") {
    setActing(offerId)
    try {
      await fetch(`/api/market/${listingId}/offers/${offerId}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ wallet: address, action }),
      })
      setReceived((prev) =>
        prev.map((r) =>
          r.offer.id === offerId
            ? { ...r, offer: { ...r.offer, status: action === "accept" ? "accepted" : "rejected" } }
            : r,
        ),
      )
    } catch { /* silent */ }
    finally { setActing(null) }
  }

  if (loading) {
    return <p className="font-mono text-[9px] text-zinc-600 pt-2">···</p>
  }

  return (
    <div className="flex flex-col gap-4 pt-1">
      {/* Received offers */}
      <div className="flex flex-col gap-2">
        <p className="font-mono text-[8px] uppercase tracking-widest text-zinc-600">{t.offersReceived}</p>
        {received.length === 0 ? (
          <p className="font-mono text-[9px] text-zinc-700">{t.noOffers}</p>
        ) : (
          received.map(({ offer, listing }) => (
            <div key={offer.id} className="flex flex-col gap-1 border border-zinc-800 bg-zinc-900/60 p-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[9px] text-zinc-200 font-medium">
                  {offer.amount_phaselq} PHASELQ
                </span>
                <OfferStatusBadge status={offer.status} t={t} />
              </div>
              <span className="font-mono text-[8px] text-zinc-600 truncate">
                {listing.name ?? `Token #${listing.token_id}`}
              </span>
              <span className="font-mono text-[8px] text-zinc-700 truncate">
                {offer.buyer_wallet.slice(0, 6)}…{offer.buyer_wallet.slice(-4)}
              </span>
              {offer.message && (
                <span className="font-mono text-[8px] text-zinc-500 italic truncate">{offer.message}</span>
              )}
              {offer.status === "pending" && (
                <div className="flex gap-2 pt-0.5">
                  <button
                    type="button"
                    disabled={acting === offer.id}
                    onClick={() => void handleAction(offer.id, offer.listing_id, "accept")}
                    className="font-mono text-[7px] uppercase tracking-widest text-green-400 hover:text-green-300 transition-colors disabled:opacity-50"
                  >
                    {t.accept}
                  </button>
                  <button
                    type="button"
                    disabled={acting === offer.id}
                    onClick={() => void handleAction(offer.id, offer.listing_id, "reject")}
                    className="font-mono text-[7px] uppercase tracking-widest text-red-400/70 hover:text-red-400 transition-colors disabled:opacity-50"
                  >
                    {t.reject}
                  </button>
                </div>
              )}
            </div>
          ))
        )}
      </div>

      {/* Sent offers */}
      <div className="flex flex-col gap-2">
        <p className="font-mono text-[8px] uppercase tracking-widest text-zinc-600">{t.offersSent}</p>
        {sent.length === 0 ? (
          <p className="font-mono text-[9px] text-zinc-700">{t.noOffers}</p>
        ) : (
          sent.map(({ offer, listing }) => (
            <div key={offer.id} className="flex items-center justify-between gap-2 border border-zinc-800 bg-zinc-900/60 p-2">
              <div className="flex flex-col gap-0.5 min-w-0">
                <span className="font-mono text-[9px] text-zinc-200">{offer.amount_phaselq} PHASELQ</span>
                <span className="font-mono text-[8px] text-zinc-600 truncate">
                  {listing?.name ?? `Token #${offer.listing_id.slice(0, 6)}`}
                </span>
              </div>
              <OfferStatusBadge status={offer.status} t={t} />
            </div>
          ))
        )}
      </div>
    </div>
  )
}
