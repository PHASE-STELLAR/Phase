import { cn } from "@/lib/utils"

type Props = {
  /** Energy in basis points (10_000 = 100%). */
  energyBp: number
  label: string
  className?: string
}

export function EnergyGaugeDisplay({ energyBp, label, className }: Props) {
  const pct = Math.max(0, Math.min(100, energyBp / 100))
  return (
    <div className={cn("w-full", className)}>
      <div className="mb-1 flex items-baseline justify-between text-[9px] uppercase tracking-wider text-zinc-500">
        <span>{label}</span>
        <span className="font-mono text-zinc-300">{pct.toFixed(2)}%</span>
      </div>
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(pct)}
        className="h-1.5 w-full overflow-hidden rounded-sm bg-zinc-800"
      >
        <div className="h-full bg-cyan-400/80 transition-[width]" style={{ width: `${pct}%` }} />
      </div>
    </div>
  )
}
