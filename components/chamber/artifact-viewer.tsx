import { ChamberCatalogThumb } from "@/components/chamber/catalog-thumb"
import { EnergyGaugeDisplay } from "@/components/chamber/energy-gauge-display"
import type { ArtifactLabelsCopy } from "@/lib/phase-copy"
import { viewerSignatureShort } from "@/lib/viewer-signature"

type Props = {
  labels: ArtifactLabelsCopy
  collectionId: number
  uri: string | null
  tokenId: number | null
  energyBp: number | null
  holder: string | null
}

/** Settlement-state view of the minted artifact; renders the locked state until a token exists. */
export function ArtifactViewer({ labels, collectionId, uri, tokenId, energyBp, holder }: Props) {
  const settled = tokenId != null && tokenId > 0
  return (
    <section aria-label={labels.ariaLabel} className="space-y-2">
      <div className="flex aspect-square w-full items-center justify-center overflow-hidden border border-zinc-700 bg-black">
        {settled && uri ? (
          <ChamberCatalogThumb collectionId={collectionId} uri={uri} />
        ) : (
          <span className="text-[10px] uppercase tracking-wider text-zinc-500">{labels.noVisual}</span>
        )}
      </div>
      <dl className="space-y-1 text-[11px]">
        <div className="flex justify-between gap-3">
          <dt className="uppercase tracking-wider text-zinc-500">{labels.serial}</dt>
          <dd className="font-mono text-zinc-200">{settled ? `#${tokenId}` : labels.dataLocked}</dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="uppercase tracking-wider text-zinc-500">{labels.owner}</dt>
          <dd className="font-mono text-zinc-200">{settled ? viewerSignatureShort(holder) : labels.dataLocked}</dd>
        </div>
      </dl>
      {settled && energyBp != null ? <EnergyGaugeDisplay energyBp={energyBp} label={labels.powerLevel} /> : null}
    </section>
  )
}
