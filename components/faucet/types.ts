export type RewardType = "genesis" | "daily" | "quest_connect_wallet" | "quest_first_collection" | "quest_first_settle"

export type RewardType = "genesis" | "daily" | "quest_connect_wallet" | "quest_first_collection" | "quest_first_settle"

export type RewardState = {
  claimable: boolean
  claimedAt: number | null
  nextAt: number | null
  amountStroops: string
  requirementMet?: boolean
  progressPct?: number
  requirementText?: string
}

export type FaucetStatusResponse = {
  enabled: boolean
  questOverview?: {
    completed: number
    total: number
    progressPct: number
  }
  rewards?: Partial<Record<RewardType, RewardState>>
}

export type ClassicLiqApiWallet = {
  enabled: boolean
  /** Issuer secret no configurado: igual podemos guiar changeTrust vía NEXT_PUBLIC_* + submit trustline. */
  trustlineFlowAvailable?: boolean
  asset?: { code: string; issuer: string }
  status?: { accountExists?: boolean; hasTrustline?: boolean }
}

export type RewardFlowPhase = "idle" | "trustline" | "transmit"

export type Props = {
  address: string | null | undefined
  tokenBalance: string
  className?: string
  /** Menos padding y márgenes (p. ej. cámara cockpit sin scroll). */
  compact?: boolean
  onNarrativeLog?: (line: string) => void
  onRefreshBalance: () => void | Promise<void>
  /**
   * Cámara / Forja: si el NFT está en custodia del emisor PHASELQ (G…), expone **Collect** → el servidor firma `transfer(issuer → usuario)` (sin `signTransaction` en cliente; sirve con Albedo u otras wallets).
   * Si `owner_of` ya es la wallet conectada, el bloque no se muestra.
   */
  freighterNftCollect?: { tokenId: number } | null
  /**
   * Cámara (columna derecha): oculta el toggle VER/OCULTAR solo de la cadena de misiones;
   * el panel completo se pliega desde el wrapper exterior.
   */
  hideInlineMissionToggle?: boolean
  /** Oculta genesis + daily (p. ej. quests solo bajo el reactor). */
  omitLiquidityLane?: boolean
  /** Oculta QUEST_01..03 (p. ej. columna derecha solo colectar). */
  omitMissionChain?: boolean
  /** Oculta cabecera de progreso + barra (la cámara pone título propio arriba). */
  omitHeader?: boolean
  /** Oculta bloque COLLECT NFT (vive con liquidez en columna derecha). */
  omitFreighterNftBlock?: boolean
}
