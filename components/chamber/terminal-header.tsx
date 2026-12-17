import type { ReactNode } from "react"
import { cn } from "@/lib/utils"

type Props = {
  title: string
  status?: string
  className?: string
  children?: ReactNode
}

export function TerminalHeader({ title, status, className, children }: Props) {
  return (
    <div className={cn("flex items-center justify-between gap-2 border-b border-cyan-500/25 px-3 py-1.5", className)}>
      <h2 className="text-[10px] font-bold uppercase tracking-[0.22em] text-cyan-300/90 sm:text-[11px]">{title}</h2>
      {status ? <span className="text-[9px] text-cyan-500/90 sm:text-[10px]">● {status}</span> : null}
      {children}
    </div>
  )
}
