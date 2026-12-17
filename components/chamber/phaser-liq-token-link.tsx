"use client"

import { TokenIcon } from "@/components/token-icon"
import { cn } from "@/lib/utils"

type Props = {
  href: string
  symbol: string
  className?: string
  iconClassName?: string
}

export function PhaserLiqTokenLink({ href, symbol, className, iconClassName }: Props) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={cn("inline-flex items-center gap-1 underline-offset-2 hover:underline", className)}
    >
      <TokenIcon className={iconClassName} />
      <span>{symbol}</span>
    </a>
  )
}
