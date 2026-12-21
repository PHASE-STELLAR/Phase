/**
 * Validaciones estrictas de variables de entorno para prevenir errores comunes
 * en la configuración de contratos y cuentas Stellar.
 */

import { StrKey, hash } from "@stellar/stellar-sdk"
import { z } from "zod"
import { checkPreviewIsolation, isPreviewDeployment } from "@/lib/preview-isolation"
import { SECRET_ENV_VARS, validateEnvSurfaces } from "@/lib/env-schemas"
import { STELLAR_PASSPHRASES } from "@/lib/stellar-network"
import { auditFeatureFlagOpsWiring, isFeatureEnabled } from "@/lib/feature-flags"
import { incSecurityCounter } from "@/lib/security-counters"

export type EnvValidationError = {
  variable: string
  issue: "missing" | "invalid_format" | "wrong_key_type" | "isolation_violation"
  message: string
  hint: string
}

export type EnvValidationResult = {
  valid: boolean
  errors: EnvValidationError[]
}

/** The log sink must be https; plain http would ship records in the clear. */
export function isValidLogSinkUrl(value: string): boolean {
  try {
    return new URL(value.trim()).protocol === "https:"
  } catch {
    return false
  }
}

function isValidContractId(value: string): boolean {
  return StrKey.isValidContract(value)
}

function isValidAccountId(value: string): boolean {
  return StrKey.isValidEd25519PublicKey(value)
}

/**
 * Valida que un ID de contrato sea válido (prefijo C...) y no una cuenta (G...)
 */
function validateContractId(
  value: string | undefined,
  varName: string,
  purpose: string,
): EnvValidationError | null {
  if (!value || value.trim().length === 0) {
    return {
      variable: varName,
      issue: "missing",
      message: `${varName} no está configurado.`,
      hint: `Debes configurar ${varName} con el Contract ID del ${purpose}. Ejemplo: stellar contract deploy...`,
    }
  }

  const trimmed = value.trim()

  // Detectar si es una cuenta G... en lugar de un contrato C...
  if (isValidAccountId(trimmed) && !isValidContractId(trimmed)) {
    return {
      variable: varName,
      issue: "wrong_key_type",
      message: `${varName} es una dirección de cuenta (G...) pero debe ser un Contract ID (C...).`,
      hint: `El valor actual parece ser una wallet Freighter. Necesitas el Contract ID del ${purpose}. Ejecuta: stellar contract deploy ... o stellar contract asset deploy ...`,
    }
  }

  if (!isValidContractId(trimmed)) {
    return {
      variable: varName,
      issue: "invalid_format",
      message: `${varName} no es un Contract ID válido.`,
      hint: `El Contract ID debe comenzar con "C" y tener 56 caracteres. Ejemplo: CDOAXHWC6YJB7U3ELV67HKJY6HEMJFBNRGJK6WZGUAELBWP3WP77RLFD`,
    }
  }

  return null
}

/**
 * Recorre claves de env en el mismo orden que `lib/phase-protocol.ts`.
 * Si ninguna está definida, la app usa defaults — no es error.
 * Si alguna está definida, debe ser un Contract ID válido (C…).
 */
function validateContractEnvChain(
  env: NodeJS.ProcessEnv,
  keys: string[],
  purpose: string,
): EnvValidationError | null {
  for (const key of keys) {
    const raw = env[key as keyof NodeJS.ProcessEnv]
    if (raw == null || String(raw).trim().length === 0) continue
    const err = validateContractId(String(raw).trim(), key, purpose)
    if (err) return err
    return null
  }
  return null
}

/**
 * Valida que una secret key sea válida
 */
function validateSecretKey(
  value: string | undefined,
  varName: string,
  required: boolean = false,
): EnvValidationError | null {
  if (!value || value.trim().length === 0) {
    if (required) {
      return {
        variable: varName,
        issue: "missing",
        message: `${varName} es requerido pero no está configurado.`,
        hint: `Configura ${varName} en tu archivo .env.local`,
      }
    }
    return null
  }

  const trimmed = value.trim()
  if (trimmed.length < 20) {
    return {
      variable: varName,
      issue: "invalid_format",
      message: `${varName} parece estar incompleto o mal formateado.`,
      hint: `La secret key debe tener al menos 20 caracteres y comenzar con "S".`,
    }
  }

  try {
    // Intentar parsear como keypair
    const { Keypair } = require("@stellar/stellar-sdk")
    Keypair.fromSecret(trimmed)
  } catch {
    return {
      variable: varName,
      issue: "invalid_format",
      message: `${varName} no es una secret key válida de Stellar.`,
      hint: `La secret key debe comenzar con "S" y ser válida para ed25519.`,
    }
  }

  return null
}

/**
 * Zod Client Schema — Enforces NEXT_PUBLIC_ prefixing and client-safe values.
 * Client bundle variables MUST NOT contain secret keys or server credentials.
 */
export const clientEnvSchema = z.object({
  NEXT_PUBLIC_PHASER_TOKEN_ID: z.string().optional().refine(
    (v) => !v || StrKey.isValidContract(v.trim()),
    { message: "NEXT_PUBLIC_PHASER_TOKEN_ID must be a valid Stellar Contract ID (C...)" },
  ),
  NEXT_PUBLIC_PHASE_PROTOCOL_ID: z.string().optional().refine(
    (v) => !v || StrKey.isValidContract(v.trim()),
    { message: "NEXT_PUBLIC_PHASE_PROTOCOL_ID must be a valid Stellar Contract ID (C...)" },
  ),
  NEXT_PUBLIC_CLASSIC_LIQ_ASSET_CODE: z.string().optional(),
  NEXT_PUBLIC_CLASSIC_LIQ_ISSUER: z.string().optional().refine(
    (v) => !v || StrKey.isValidEd25519PublicKey(v.trim()),
    { message: "NEXT_PUBLIC_CLASSIC_LIQ_ISSUER must be a valid Stellar Public Key (G...)" },
  ),
})

/**
 * Zod Server Schema — Validates server-only configuration, secrets, and RPC endpoints.
 * Ensures secret keys (e.g. starting with 'S') stay on the server.
 */
export const serverEnvSchema = z.object({
  ADMIN_SECRET_KEY: z.string().optional().refine(
    (v) => !v || StrKey.isValidEd25519SecretSeed(v.trim()),
    { message: "ADMIN_SECRET_KEY must be a valid Stellar Secret Key (S...)" },
  ),
  X402_FACILITATOR_SECRET: z.string().optional().refine(
    (v) => !v || StrKey.isValidEd25519SecretSeed(v.trim()),
    { message: "X402_FACILITATOR_SECRET must be a server-only Stellar facilitator secret key" },
  ),
  X402_FACILITATOR_URL: z.string().optional().refine(
    (v) => !v || /^https:\/\//i.test(v.trim()),
    { message: "X402_FACILITATOR_URL must use HTTPS" },
  ),
  FAUCET_DISTRIBUTOR_SECRET_KEY: z.string().optional().refine(
    (v) => !v || StrKey.isValidEd25519SecretSeed(v.trim()),
    { message: "FAUCET_DISTRIBUTOR_SECRET_KEY must be a valid Stellar Secret Key (S...)" },
  ),
  STELLAR_RPC_URL: z.string().optional().refine(
    (v) => !v || /^https?:\/\//i.test(v.trim()),
    { message: "STELLAR_RPC_URL must be a valid HTTP/HTTPS URL" },
  ),
  STELLAR_RPC_FALLBACK_URLS: z.string().optional(),
  LOG_SINK_URL: z.string().optional().refine(
    (v) => !v || isValidLogSinkUrl(v),
    { message: "LOG_SINK_URL must be a valid https:// URL" },
  ),
  SOROBAN_PROXY_FETCH_TIMEOUT_MS: z.string().optional().refine(
    (v) => {
      if (!v) return true
      const n = Number.parseInt(v, 10)
      return Number.isFinite(n) && n >= 1000
    },
    { message: "SOROBAN_PROXY_FETCH_TIMEOUT_MS must be a positive integer" },
  ),
})

export function validateClientEnv(rawEnv: Record<string, string | undefined> = process.env): EnvValidationResult {
  const errors: EnvValidationError[] = []

  const parsed = clientEnvSchema.safeParse(rawEnv)
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const variable = String(issue.path[0] || "CLIENT_ENV")
      errors.push({
        variable,
        issue: "invalid_format",
        message: issue.message,
        hint: "Verifica que las variables públicas NEXT_PUBLIC_* tengan el formato correcto.",
      })
    }
  }

  // Security Audit: Check that no secret key is exposed in NEXT_PUBLIC_ variables
  for (const [key, value] of Object.entries(rawEnv)) {
    if (key.startsWith("NEXT_PUBLIC_") && value) {
      if (StrKey.isValidEd25519SecretSeed(value.trim())) {
        errors.push({
          variable: key,
          issue: "wrong_key_type",
          message: `CRITICAL: Secret key starting with 'S' detected in client variable ${key}!`,
          hint: "NUNCA expongas secret keys (S...) en variables de entorno cliente NEXT_PUBLIC_*.",
        })
      }
    }
  }

  return { valid: errors.length === 0, errors }
}

export function validateServerEnv(rawEnv: Record<string, string | undefined> = process.env): EnvValidationResult {
  const errors: EnvValidationError[] = []
  const parsed = serverEnvSchema.safeParse(rawEnv)
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const variable = String(issue.path[0] || "SERVER_ENV")
      errors.push({
        variable,
        issue: "invalid_format",
        message: issue.message,
        hint: "Verifica la configuración de servidor en .env.local",
      })
    }
  }
  return { valid: errors.length === 0, errors }
}

/**
 * Valida la configuración completa de entorno para PHASE
 */
export function validatePhaseEnv(): EnvValidationResult {
  const env = process.env || {}
  const errors: EnvValidationError[] = []
  if (isFeatureEnabled("phase-373")) {
    if (!env.X402_FACILITATOR_SECRET?.trim()) {
      errors.push({ variable: "X402_FACILITATOR_SECRET", issue: "missing", message: "Facilitator authorization is enabled but the facilitator key is missing.", hint: "Configure a dedicated server-only testnet facilitator key; never use a user wallet key." })
    }
    if (env.STELLAR_NETWORK === "mainnet") {
      errors.push({ variable: "STELLAR_NETWORK", issue: "invalid_format", message: "The current x402 facilitator integration is testnet-only.", hint: "Keep phase-373 disabled on mainnet until a separate reviewed mainnet integration exists." })
    }
  }
  if (env.FEATURE_PHASE_176 === "1" || env.NEXT_PUBLIC_FEATURE_PHASE_176 === "1") {
    const mode = env.PHASE_KYC_MODE ?? "off"
    if (!["off", "mock", "live"].includes(mode) || (mode === "mock" && env.STELLAR_NETWORK === "mainnet")) {
      errors.push({ variable: "PHASE_KYC_MODE", issue: "invalid_format", message: "Invalid KYC mode for this network.", hint: "Use off, mock (testnet only), or live." })
    }
    if (mode !== "off") for (const key of ["PHASE_KYC_HASH_KEY", "PHASE_KYC_WEBHOOK_SECRET"] as const) {
      if ((env[key]?.length ?? 0) < 32) errors.push({ variable: key, issue: "missing", message: "Compliance key must contain at least 32 characters.", hint: "Configure a private server-runtime key." })
    }
    if (mode === "live") {
      try { if (new URL(env.PHASE_SANCTIONS_URL ?? "").protocol !== "https:") throw new Error() }
      catch { errors.push({ variable: "PHASE_SANCTIONS_URL", issue: "invalid_format", message: "HTTPS screening endpoint required.", hint: "Configure the server-side sanctions adapter URL." }) }
    }
  }

  const clientRes = validateClientEnv(env)
  if (!clientRes.valid) errors.push(...clientRes.errors)

  const serverRes = validateServerEnv(env)
  if (!serverRes.valid) errors.push(...serverRes.errors)

  // Contratos Soroban: mismas claves y defaults que `phase-protocol.ts` (omitir "missing" si todo vacío).
  const tokenContract = validateContractEnvChain(
    env,
    [
      "NEXT_PUBLIC_PHASER_TOKEN_ID",
      "PHASER_TOKEN_ID",
      "NEXT_PUBLIC_TOKEN_CONTRACT_ID",
      "TOKEN_CONTRACT_ID",
      "MOCK_TOKEN_ID",
    ],
    "token PHASELQ (Soroban)",
  )
  if (tokenContract) errors.push(tokenContract)

  const phaseProtocol = validateContractEnvChain(
    env,
    ["NEXT_PUBLIC_PHASE_PROTOCOL_ID", "PHASE_PROTOCOL_ID"],
    "protocolo PHASE (NFT)",
  )
  if (phaseProtocol) errors.push(phaseProtocol)

  for (const violation of checkPreviewIsolation(env)) {
    errors.push({
      variable: violation.variable,
      issue: "isolation_violation",
      message: violation.message,
      hint: violation.hint,
    })
    incSecurityCounter("preview_isolation_violation")
  }

  // Validar secret keys del faucet si están configuradas
  const adminSecret = validateSecretKey(env.ADMIN_SECRET_KEY, "ADMIN_SECRET_KEY")
  if (adminSecret) errors.push(adminSecret)

  const distributorSecret = validateSecretKey(env.FAUCET_DISTRIBUTOR_SECRET_KEY, "FAUCET_DISTRIBUTOR_SECRET_KEY")
  if (distributorSecret) errors.push(distributorSecret)

  return {
    valid: errors.length === 0,
    errors,
  }
}

/**
 * Verifica si ADMIN_SECRET_KEY corresponde al issuer del asset clásico
 * Devuelve null si todo está bien, o un mensaje de error si hay problema
 */
export function validateFaucetIssuerConfig(
  adminSecret: string | undefined,
  expectedIssuer: string,
): string | null {
  if (!adminSecret || adminSecret.trim().length < 20) {
    return null // No hay admin configurado, no es error (puede usar distributor)
  }

  try {
    const { Keypair } = require("@stellar/stellar-sdk")
    const kp = Keypair.fromSecret(adminSecret.trim())
    const signerPublic = kp.publicKey()

    if (signerPublic !== expectedIssuer) {
      return `ADMIN_SECRET_KEY (${signerPublic.slice(0, 8)}...) no coincide con el issuer esperado (${expectedIssuer.slice(0, 8)}...). ` +
        `Para el modo mint del faucet, ADMIN_SECRET_KEY debe ser el secret del issuer del asset PHASELQ. ` +
        `Alternativa: usa FAUCET_DISTRIBUTOR_SECRET_KEY para modo transfer.`
    }
  } catch {
    return "ADMIN_SECRET_KEY no es una secret key válida de Stellar."
  }

  return null
}

// ─── phase-95: follow-graph export and import portability (isolated) ───────
//
// Social graphs were previously locked to the platform — a wallet's follows
// lived only in `lib/follow-store.ts`'s file-backed store, with no way to
// take that graph elsewhere or restore it. This module builds a portable,
// versioned, checksummed export bundle and validates a bundle before import,
// preserving `scripts/diagnose-env.ts` / `diagnose-env.ts` wiring (which only
// prints a readiness summary, unchanged behavior when the flag is off).
//
// Feature flag: phase-95 (NEXT_PUBLIC_FEATURE_PHASE_95 / FEATURE_PHASE_95)
// Rollback: unset flag → export/import calls throw FLAG_DISABLED; existing
//           follow-store data is untouched (read/write path in follow-store.ts
//           is not modified by this module).

export function isPhase95Enabled(wallet?: string): boolean {
  return isFeatureEnabled("phase-95", wallet ? { wallet } : undefined)
}

export function flag95RollbackNote(): string {
  return "Rollback phase-95: unset NEXT_PUBLIC_FEATURE_PHASE_95 / FEATURE_PHASE_95 or set to 0/false and restart. Follow-store data is untouched; export/import simply becomes unavailable."
}

const STELLAR_G_REGEX = /^G[A-Z2-7]{55}$/
export const FOLLOW_GRAPH_EXPORT_FORMAT_VERSION = 1 as const

export const FollowGraphExportSchema = z.object({
  format: z.literal("phase-follow-graph"),
  version: z.literal(1),
  wallet: z.string().trim().length(56).regex(STELLAR_G_REGEX, "Invalid Stellar G address"),
  following: z.array(z.string().trim().length(56).regex(STELLAR_G_REGEX)).max(10_000),
  followers: z.array(z.string().trim().length(56).regex(STELLAR_G_REGEX)).max(10_000),
  exportedAt: z.number().int().min(0),
  checksum: z.string().regex(/^[a-f0-9]{16}$/, "Invalid checksum"),
})

export type FollowGraphExport = z.infer<typeof FollowGraphExportSchema>

export class FollowGraphPortabilityError extends Error {
  code: "FLAG_DISABLED" | "VALIDATION_FAILED" | "CHECKSUM_MISMATCH" | "WALLET_MISMATCH"
  constructor(code: FollowGraphPortabilityError["code"], message: string) {
    super(message)
    this.name = "FollowGraphPortabilityError"
    this.code = code
  }
}

/** Deterministic 16-hex-char checksum (FNV-1a) so tampered/corrupted bundles are caught before import. */
export function computeFollowGraphChecksum(wallet: string, following: string[], followers: string[]): string {
  const payload = `${wallet}|${[...following].sort().join(",")}|${[...followers].sort().join(",")}`
  let h1 = 0x811c9dc5
  let h2 = 0x811c9dc5
  for (let i = 0; i < payload.length; i++) {
    const c = payload.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193)
    h2 = Math.imul(h2 ^ c ^ 0x9e3779b9, 0x01000193)
  }
  const hex1 = (h1 >>> 0).toString(16).padStart(8, "0")
  const hex2 = (h2 >>> 0).toString(16).padStart(8, "0")
  return (hex1 + hex2).slice(0, 16)
}

/** Builds a portable, checksummed export bundle for a wallet's follow graph. */
export function buildFollowGraphExport(
  wallet: string,
  following: string[],
  followers: string[],
): FollowGraphExport {
  if (!isPhase95Enabled(wallet)) {
    throw new FollowGraphPortabilityError("FLAG_DISABLED", "Follow-graph export disabled (phase-95 flag off)")
  }
  const cleanWallet = wallet.trim()
  const bundle: FollowGraphExport = {
    format: "phase-follow-graph",
    version: FOLLOW_GRAPH_EXPORT_FORMAT_VERSION,
    wallet: cleanWallet,
    following: [...new Set(following.map((w) => w.trim()))],
    followers: [...new Set(followers.map((w) => w.trim()))],
    exportedAt: Date.now(),
    checksum: computeFollowGraphChecksum(cleanWallet, following, followers),
  }
  const parsed = FollowGraphExportSchema.safeParse(bundle)
  if (!parsed.success) {
    throw new FollowGraphPortabilityError("VALIDATION_FAILED", parsed.error.message)
  }
  return parsed.data
}

export type ImportedFollowGraph = {
  wallet: string
  following: string[]
  followers: string[]
}

/**
 * Validates an import bundle (schema, checksum, and — unless explicitly
 * bypassed — the wallet identity) before it is merged into the follow-store.
 */
export function parseFollowGraphImport(
  raw: unknown,
  opts: { expectedWallet?: string } = {},
): ImportedFollowGraph {
  if (!isPhase95Enabled()) {
    throw new FollowGraphPortabilityError("FLAG_DISABLED", "Follow-graph import disabled (phase-95 flag off)")
  }
  const parsed = FollowGraphExportSchema.safeParse(raw)
  if (!parsed.success) {
    throw new FollowGraphPortabilityError("VALIDATION_FAILED", parsed.error.message)
  }
  const bundle = parsed.data
  const recomputed = computeFollowGraphChecksum(bundle.wallet, bundle.following, bundle.followers)
  if (recomputed !== bundle.checksum) {
    throw new FollowGraphPortabilityError("CHECKSUM_MISMATCH", "Follow-graph bundle checksum does not match its contents; bundle may be corrupted or tampered with.")
  }
  if (opts.expectedWallet && opts.expectedWallet.trim() !== bundle.wallet) {
    throw new FollowGraphPortabilityError("WALLET_MISMATCH", `Bundle wallet ${bundle.wallet.slice(0, 6)}… does not match expected wallet ${opts.expectedWallet.slice(0, 6)}….`)
  }
  return { wallet: bundle.wallet, following: bundle.following, followers: bundle.followers }
}

/**
 * `scripts/diagnose-env.ts` / `diagnose-env.ts` wiring hook: audits that the
 * export/import schema is loadable/consistent without touching the follow
 * store, so the diagnose script keeps printing its summary unchanged.
 */
export function auditFollowGraphPortabilityWiring(): { ok: boolean; note: string } {
  if (!isPhase95Enabled()) {
    return { ok: true, note: "[phase-95] follow-graph export/import disabled; nothing to audit." }
  }
  const probeWallet = "G" + "A".repeat(55)
  try {
    const bundle = buildFollowGraphExport(probeWallet, [], [])
    parseFollowGraphImport(bundle, { expectedWallet: probeWallet })
    return { ok: true, note: "[phase-95] follow-graph portability wiring OK. " + flag95RollbackNote() }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, note: `[phase-95] follow-graph portability schema drift (unexpected, report): ${msg}` }
  }
}

// ─── phase-266: env schemas per surface, fail-closed startup (issue #724) ───
//
// `lib/env-schemas.ts` declares every variable the app reads, one Zod schema
// per surface. The rules below span several variables and fail closed:
// conflicting passphrases, mainnet without the cutover ACK, a secret value
// re-exported through a NEXT_PUBLIC_* variable, and a preview whose
// credentials match production (or that cannot prove they do not).
//
// Feature flag: phase-266 (NEXT_PUBLIC_FEATURE_PHASE_266 / FEATURE_PHASE_266)
// Rollback: unset the flag; startup validation only logs warnings and never
// blocks a boot. No configuration changes are needed either way.

type RawEnv = Record<string, string | undefined>

export function isEnvSchemaValidationEnabled(): boolean {
  return isFeatureEnabled("phase-266")
}

function sha256Hex(value: string): string {
  return hash(Buffer.from(value, "utf8")).toString("hex")
}

function configured(env: RawEnv, name: string): string | null {
  const value = env[name]?.trim()
  return value ? value : null
}

/** Rules that span several variables; each one fails closed. */
export function validateEnvCrossRules(env: RawEnv = process.env): EnvValidationError[] {
  const errors: EnvValidationError[] = []
  const network = (configured(env, "STELLAR_NETWORK") ?? "testnet").toLowerCase()
  const expected = network === "mainnet" || network === "testnet" ? STELLAR_PASSPHRASES[network] : null

  const overrides = ["STELLAR_NETWORK_PASSPHRASE", "NEXT_PUBLIC_STELLAR_NETWORK_PASSPHRASE"]
    .map((name) => [name, configured(env, name)] as const)
    .filter((entry): entry is readonly [string, string] => entry[1] !== null)
  for (const [name, value] of overrides) {
    if (expected && value !== expected) {
      errors.push({
        variable: name,
        issue: "invalid_format",
        message: `${name} does not match STELLAR_NETWORK=${network}.`,
        hint: "Remove the override or set it to the passphrase of STELLAR_NETWORK; mixed domains are refused.",
      })
    }
  }
  if (overrides.length === 2 && overrides[0][1] !== overrides[1][1]) {
    errors.push({
      variable: "NEXT_PUBLIC_STELLAR_NETWORK_PASSPHRASE",
      issue: "invalid_format",
      message: "The server and client passphrase overrides disagree.",
      hint: "The browser and the server must sign for the same network.",
    })
  }

  if (network === "mainnet" && configured(env, "PHASE_MAINNET_CUTOVER_ACK") !== "1") {
    errors.push({
      variable: "PHASE_MAINNET_CUTOVER_ACK",
      issue: "missing",
      message: "STELLAR_NETWORK=mainnet without PHASE_MAINNET_CUTOVER_ACK=1.",
      hint: "Complete the mainnet cutover ceremony and set PHASE_MAINNET_CUTOVER_ACK=1.",
    })
  }

  const secretValues = new Map<string, string>()
  for (const name of SECRET_ENV_VARS) {
    const value = configured(env, name)
    if (value) secretValues.set(value, name)
  }
  for (const [name, value] of Object.entries(env)) {
    if (!name.startsWith("NEXT_PUBLIC_") || !value?.trim()) continue
    const leaked = secretValues.get(value.trim())
    if (leaked) {
      errors.push({
        variable: name,
        issue: "wrong_key_type",
        message: `${name} carries the value of the secret ${leaked} into the client bundle.`,
        hint: "Secrets stay in server-only variables; never copy them into NEXT_PUBLIC_*.",
      })
    }
  }

  if (isPreviewDeployment(env)) {
    if (network === "mainnet") {
      errors.push({
        variable: "STELLAR_NETWORK",
        issue: "isolation_violation",
        message: "Previews must run on testnet.",
        hint: "Unset STELLAR_NETWORK or set it to testnet for the preview environment.",
      })
    }
    const productionDigests = new Set(
      (env.PHASE_PROD_SECRET_SHA256S ?? "")
        .split(",")
        .map((digest) => digest.trim().toLowerCase())
        .filter(Boolean),
    )
    if (secretValues.size > 0 && productionDigests.size === 0) {
      errors.push({
        variable: "PHASE_PROD_SECRET_SHA256S",
        issue: "isolation_violation",
        message: "This preview has credentials but no production fingerprints to check them against.",
        hint: "Set PHASE_PROD_SECRET_SHA256S (SHA-256 of each production credential) on preview deployments.",
      })
    }
    for (const [value, name] of secretValues) {
      if (productionDigests.has(sha256Hex(value))) {
        errors.push({
          variable: name,
          issue: "isolation_violation",
          message: `${name} in this preview is a production credential.`,
          hint: "Give previews their own credentials; a preview must never hold production secrets.",
        })
      }
    }
  }
  return errors
}

/** Every surface schema plus the cross-variable rules. */
export function validateEnvSchemas(env: RawEnv = process.env): EnvValidationResult {
  const errors: EnvValidationError[] = validateEnvSurfaces(env).map((issue) => ({
    variable: issue.variable,
    issue: "invalid_format",
    message: issue.message,
    hint: `Check the ${issue.surface} settings in docs/ENVIRONMENT.md.`,
  }))
  errors.push(...validateEnvCrossRules(env))
  return { valid: errors.length === 0, errors }
}

export class EnvValidationStartupError extends Error {
  readonly result: EnvValidationResult
  constructor(result: EnvValidationResult) {
    super(formatEnvValidationErrors(result))
    this.name = "EnvValidationStartupError"
    this.result = result
  }
}

/**
 * Called from `instrumentation.ts` when a Node server (production or preview)
 * starts. With phase-266 on, invalid configuration throws and the server does
 * not boot; with it off, the same findings are only logged.
 */
export function enforceEnvAtStartup(
  env: RawEnv = process.env,
  log: Pick<Console, "warn"> = console,
): { enforced: boolean; result: EnvValidationResult } {
  const result = validateEnvSchemas(env)
  if (!isEnvSchemaValidationEnabled()) {
    if (!result.valid) log.warn(`[phase-266] env validation (warning only):\n${formatEnvValidationErrors(result)}`)
    return { enforced: false, result }
  }
  if (!result.valid) throw new EnvValidationStartupError(result)
  return { enforced: true, result }
}

/**
 * Formatea errores de validación para mostrar en consola
 */
export function formatEnvValidationErrors(result: EnvValidationResult): string {
  if (result.valid) return "✓ Configuración de entorno válida"

  const lines = ["✗ Errores en la configuración de entorno:"]
  for (const err of result.errors) {
    lines.push(`\n[${err.variable}] ${err.issue.toUpperCase()}`)
    lines.push(`  Error: ${err.message}`)
    lines.push(`  Hint: ${err.hint}`)
  }
  return lines.join("\n")
}

// ── module #50 (phase-50): quest A/B variant experimentation framework ─────
//
// Reward tuning used to be guesswork: a single hard-coded payout with no way to
// compare alternatives against the same audience. This isolated, flag-gated
// module assigns a wallet to a weighted variant of a quest experiment
// deterministically (same wallet → same variant for the life of the
// experiment), with an optional holdout group, schema-validated config, and
// typed error boundaries. Nothing here mutates any store — assignment is a pure
// function of (experimentId, wallet, config).
//
// Feature flag: phase-50 (NEXT_PUBLIC_FEATURE_PHASE_50 / FEATURE_PHASE_50)
// Rollback: unset the flag → assignQuestVariant throws FLAG_DISABLED and callers
//           fall back to their static reward. No data migration to undo.

export function isQuestExperimentEnabled(wallet?: string): boolean {
  return isFeatureEnabled("phase-50", wallet ? { wallet } : undefined)
}

export function flag50RollbackNote(): string {
  return "Rollback phase-50: unset NEXT_PUBLIC_FEATURE_PHASE_50 / FEATURE_PHASE_50 or set to 0/false and restart. Quest reward assignment reverts to the caller's static payout; no data migration to undo."
}

const QUEST_ID_REGEX = /^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$/i

export const QuestVariantSchema = z.object({
  id: z.string().trim().regex(QUEST_ID_REGEX, "Variant id must be 2-64 chars, alphanumeric plus . _ -"),
  weight: z.number().finite().gt(0).max(1_000_000),
  rewardAmount: z.number().finite().min(0).max(1_000_000_000),
  rewardCurrency: z.string().trim().min(1).max(12).default("PHASELQ"),
  cooldownHours: z.number().finite().min(0).max(8_760).default(24),
})

export type QuestVariant = z.infer<typeof QuestVariantSchema>

export const QuestExperimentSchema = z
  .object({
    experimentId: z.string().trim().regex(QUEST_ID_REGEX, "experimentId must be 2-64 chars, alphanumeric plus . _ -"),
    enabled: z.boolean().default(true),
    holdoutPercent: z.number().finite().min(0).max(90).default(0),
    variants: z.array(QuestVariantSchema).min(2).max(8),
  })
  .refine(
    (cfg) => new Set(cfg.variants.map((v) => v.id)).size === cfg.variants.length,
    { message: "Variant ids must be unique within an experiment", path: ["variants"] },
  )

export type QuestExperiment = z.infer<typeof QuestExperimentSchema>

export class QuestExperimentError extends Error {
  code: "FLAG_DISABLED" | "VALIDATION_FAILED" | "EXPERIMENT_DISABLED"
  details?: unknown
  constructor(code: QuestExperimentError["code"], message: string, details?: unknown) {
    super(message)
    this.name = "QuestExperimentError"
    this.code = code
    this.details = details
  }
}

/** Deterministic 0..9999 bucket for (experimentId, wallet) — FNV-1a, no PRNG state. */
export function questExperimentBucket(experimentId: string, wallet: string): number {
  const payload = `${experimentId.trim().toLowerCase()}|${wallet.trim()}`
  let h = 0x811c9dc5
  for (let i = 0; i < payload.length; i++) {
    h = Math.imul(h ^ payload.charCodeAt(i), 0x01000193)
  }
  return (h >>> 0) % 10_000
}

/** Parses and validates a raw experiment config; throws QuestExperimentError on bad input. */
export function parseQuestExperimentConfig(raw: unknown): QuestExperiment {
  const parsed = QuestExperimentSchema.safeParse(raw)
  if (!parsed.success) {
    throw new QuestExperimentError("VALIDATION_FAILED", "Invalid quest experiment config", parsed.error.flatten())
  }
  return parsed.data
}

export type QuestVariantAssignment = {
  experimentId: string
  wallet: string
  bucket: number
  holdout: boolean
  variantId: string | null
  variant: QuestVariant | null
}

/**
 * Assigns a wallet to a weighted variant (or the holdout group) of a quest
 * experiment. Deterministic: the same wallet always resolves to the same
 * variant while the config's variant set and weights are unchanged.
 */
export function assignQuestVariant(rawConfig: unknown, wallet: string, opts: { force?: boolean } = {}): QuestVariantAssignment {
  if (!opts.force && !isQuestExperimentEnabled(wallet)) {
    throw new QuestExperimentError("FLAG_DISABLED", "Quest A/B experimentation disabled (phase-50 flag off)", {
      rollback: flag50RollbackNote(),
    })
  }
  const cleanWallet = wallet.trim()
  if (!cleanWallet) {
    throw new QuestExperimentError("VALIDATION_FAILED", "wallet is required for variant assignment")
  }
  const config = parseQuestExperimentConfig(rawConfig)
  if (!config.enabled) {
    throw new QuestExperimentError("EXPERIMENT_DISABLED", `Experiment "${config.experimentId}" is disabled`)
  }

  const bucket = questExperimentBucket(config.experimentId, cleanWallet)
  const holdoutCutoff = Math.round(config.holdoutPercent * 100) // percent → 0..9000 of 10000
  if (bucket < holdoutCutoff) {
    return { experimentId: config.experimentId, wallet: cleanWallet, bucket, holdout: true, variantId: null, variant: null }
  }

  const totalWeight = config.variants.reduce((sum, v) => sum + v.weight, 0)
  const span = 10_000 - holdoutCutoff
  const scaled = ((bucket - holdoutCutoff) / span) * totalWeight
  let cursor = 0
  for (const variant of config.variants) {
    cursor += variant.weight
    if (scaled < cursor) {
      return { experimentId: config.experimentId, wallet: cleanWallet, bucket, holdout: false, variantId: variant.id, variant }
    }
  }
  const last = config.variants[config.variants.length - 1]!
  return { experimentId: config.experimentId, wallet: cleanWallet, bucket, holdout: false, variantId: last.id, variant: last }
}

/** Weight distribution summary for diagnostics / dashboards — no wallet input. */
export function summarizeQuestExperiment(rawConfig: unknown): {
  experimentId: string
  enabled: boolean
  holdoutPercent: number
  variants: { id: string; sharePercent: number; rewardAmount: number }[]
} {
  const config = parseQuestExperimentConfig(rawConfig)
  const totalWeight = config.variants.reduce((sum, v) => sum + v.weight, 0)
  const assignable = 100 - config.holdoutPercent
  return {
    experimentId: config.experimentId,
    enabled: config.enabled,
    holdoutPercent: config.holdoutPercent,
    variants: config.variants.map((v) => ({
      id: v.id,
      sharePercent: Math.round((v.weight / totalWeight) * assignable * 100) / 100,
      rewardAmount: v.rewardAmount,
    })),
  }
}

/**
 * `scripts/diagnose-env.ts` / `diagnose-env.ts` wiring hook: exercises the
 * schema and the deterministic assignment path against a probe config so config
 * drift or bucketing regressions surface in the readiness summary.
 */
export function auditQuestExperimentWiring(): { ok: boolean; note: string } {
  if (!isQuestExperimentEnabled()) {
    return { ok: true, note: "[phase-50] quest A/B experimentation disabled; nothing to audit." }
  }
  const probe = {
    experimentId: "diagnose-probe",
    holdoutPercent: 10,
    variants: [
      { id: "control", weight: 1, rewardAmount: 100 },
      { id: "variant-a", weight: 1, rewardAmount: 150 },
    ],
  }
  try {
    const a = assignQuestVariant(probe, "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", { force: true })
    const b = assignQuestVariant(probe, "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", { force: true })
    if (a.variantId !== b.variantId || a.bucket !== b.bucket) {
      return { ok: false, note: "[phase-50] quest variant assignment is not deterministic (report)." }
    }
    summarizeQuestExperiment(probe)
    return { ok: true, note: `[phase-50] quest A/B experimentation wiring OK. ${flag50RollbackNote()}` }
  } catch (e) {
    return { ok: false, note: `[phase-50] quest experiment schema drift (unexpected, report): ${e instanceof Error ? e.message : String(e)}` }
  }
}

// ── phase-80, phase-81, bulk-listing, escrow wiring diagnostics ────────────

/**
 * Audit all Phase feature flags and module wiring for diagnostics
 */
export async function auditPhaseFeatureWiring(): Promise<{ ok: boolean; notes: string[] }> {
  const notes: string[] = []
  let allOk = true

  // Audit phase-95 (follow-graph portability)
  const phase95 = auditFollowGraphPortabilityWiring()
  notes.push(phase95.note)
  if (!phase95.ok) allOk = false

  // Audit phase-174 (feature-flag ops: staged rollout, wallet targeting & kill-switch)
  const phase174 = auditFeatureFlagOpsWiring()
  notes.push(phase174.note)
  if (!phase174.ok) allOk = false

  // Audit phase-80 (fractional ownership)
  try {
    const { auditFractionalOwnershipWiring } = await import("@/lib/fractional-ownership")
    const phase80 = auditFractionalOwnershipWiring()
    notes.push(phase80.note)
    if (!phase80.ok) allOk = false
  } catch (e) {
    notes.push(`[phase-80] Module load error: ${e instanceof Error ? e.message : String(e)}`)
    allOk = false
  }

  // Audit phase-81 (signal threads)
  try {
    const { auditSignalThreadWiring } = await import("@/lib/signal-threads")
    const phase81 = auditSignalThreadWiring()
    notes.push(phase81.note)
    if (!phase81.ok) allOk = false
  } catch (e) {
    notes.push(`[phase-81] Module load error: ${e instanceof Error ? e.message : String(e)}`)
    allOk = false
  }

  // Audit bulk-listing wizard
  try {
    const { auditBulkListingWiring } = await import("@/lib/bulk-listing")
    const bulkListing = auditBulkListingWiring()
    notes.push(bulkListing.note)
    if (!bulkListing.ok) allOk = false
  } catch (e) {
    notes.push(`[bulk-listing] Module load error: ${e instanceof Error ? e.message : String(e)}`)
    allOk = false
  }

  // Audit escrow settlement
  try {
    const { auditEscrowSettlementWiring } = await import("@/lib/escrow-settlement")
    const escrow = auditEscrowSettlementWiring()
    notes.push(escrow.note)
    if (!escrow.ok) allOk = false
  } catch (e) {
    notes.push(`[escrow] Module load error: ${e instanceof Error ? e.message : String(e)}`)
    allOk = false
  }

  return { ok: allOk, notes }
}
