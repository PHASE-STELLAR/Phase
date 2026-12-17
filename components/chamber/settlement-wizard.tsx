import type { SettlementStage, SettlementStatus } from "@/components/chamber/use-chamber-settlement"
import type { pickCopy } from "@/lib/phase-copy"
import { viewerSignatureShort } from "@/lib/viewer-signature"
import { cn } from "@/lib/utils"

type WizardCopy = ReturnType<typeof pickCopy>["chamber"]["settlementWizard"]

type Props = {
  copy: WizardCopy
  stage: SettlementStage
  status: SettlementStatus
  signerAddress: string | null
  priceDisplay: string
  tokenSymbol: string
  hash: string | null
  error: string | null
}

type Step = Exclude<SettlementStage, "idle">

const ORDER: Step[] = ["building", "signing", "submitting", "confirming", "done"]

/** Step tracker driven by the real settle state (build → wallet sign → submit → confirm). */
export function SettlementWizard({ copy, stage, status, signerAddress, priceDisplay, tokenSymbol, hash, error }: Props) {
  const labels: Record<Step, string> = {
    building: copy.stepBuild,
    signing: copy.stepSign,
    submitting: copy.stepSubmit,
    confirming: copy.stepConfirm,
    done: copy.stepDone,
  }
  const current = (ORDER as SettlementStage[]).indexOf(stage)
  return (
    <section aria-label={copy.title} className="space-y-2 border border-zinc-700 bg-zinc-950/60 p-2.5 text-[11px]">
      <h3 className="text-[10px] font-bold uppercase tracking-[0.22em] text-cyan-300/90">{copy.title}</h3>
      <dl className="space-y-0.5 text-zinc-300">
        <div className="flex justify-between gap-3">
          <dt className="text-zinc-500">{copy.priceLabel}</dt>
          <dd className="font-mono">
            {priceDisplay} {tokenSymbol}
          </dd>
        </div>
        <div className="flex justify-between gap-3">
          <dt className="text-zinc-500">{copy.signerLabel}</dt>
          <dd className="font-mono">{viewerSignatureShort(signerAddress)}</dd>
        </div>
      </dl>
      <ol className="space-y-0.5">
        {ORDER.map((s, i) => {
          const finished = status === "done" || i < current
          const active = status === "busy" && i === current
          return (
            <li
              key={s}
              className={cn(
                "font-mono",
                finished ? "text-emerald-300" : active ? "text-cyan-200 motion-safe:animate-pulse" : "text-zinc-600",
              )}
            >
              {finished ? "■" : active ? "▶" : "□"} {labels[s]}
            </li>
          )
        })}
      </ol>
      {hash ? (
        <p className="break-all font-mono text-[10px] text-zinc-400">
          {copy.txHashLabel}: {hash}
        </p>
      ) : null}
      {status === "error" ? (
        <p role="alert" className="text-[10px] text-red-300">
          {copy.failed}
          {error ? `: ${error}` : ""}
        </p>
      ) : null}
    </section>
  )
}
