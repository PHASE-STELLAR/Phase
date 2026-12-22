"use client"

import { useState } from "react"
import { useWallet } from "@/components/wallet-provider"
import { useLang } from "@/components/lang-context"
import { WalletAvatar } from "@/components/wallet-avatar"
import { signSignalPayload } from "@/lib/viewer-signature"
import { useSignalCRDT } from "@/hooks/use-signal-crdt"
import type { SignalReply } from "@/lib/signal-store"

const copy = {
  en: {
    replies: "REPLIES",
    noReplies: "[ NO_REPLIES_YET ]",
    placeholder: "Write a reply…",
    cta: "[ REPLY ]",
    ctaBusy: "[ SENDING… ]",
    noWallet: "[ CONNECT_WALLET_TO_REPLY ]",
    walletBadge: "✓ WALLET",
    verifiedBadge: "✓ VERIFIED",
    conflict: "[ SIGNAL_CHANGED_REFRESH_AND_RETRY ]",
    collabLabel: "COLLABORATIVE_DRAFT",
    collabSyncing: "[ CONNECTING_TO_SHARED_DRAFT ]",
    collabOffline: "[ SHARED_DRAFT_OFFLINE ]",
    collabPublish: "[ PUBLISH_VERSION ]",
    collabPublishing: "[ PUBLISHING… ]",
    collabConflict: "[ PUBLISHED_VERSION_CHANGED_DRAFT_PRESERVED ]",
    collabSaved: "[ PUBLISHED ]",
    collabUnsaved: "[ UNPUBLISHED_DRAFT ]",
  },
  es: {
    replies: "RESPUESTAS",
    noReplies: "[ SIN_RESPUESTAS ]",
    placeholder: "Escribe una respuesta…",
    cta: "[ RESPONDER ]",
    ctaBusy: "[ ENVIANDO… ]",
    noWallet: "[ CONECTAR_WALLET_PARA_RESPONDER ]",
    walletBadge: "✓ WALLET",
    verifiedBadge: "✓ VERIFICADO",
    conflict: "[ SEÑAL_ACTUALIZADA_REFRESCA_Y_REINTENTA ]",
    collabLabel: "BORRADOR_COLABORATIVO",
    collabSyncing: "[ CONECTANDO_BORRADOR_COMPARTIDO ]",
    collabOffline: "[ BORRADOR_COMPARTIDO_SIN_CONEXION ]",
    collabPublish: "[ PUBLICAR_VERSION ]",
    collabPublishing: "[ PUBLICANDO… ]",
    collabConflict: "[ VERSION_CAMBIO_BORRADOR_CONSERVADO ]",
    collabSaved: "[ PUBLICADO ]",
    collabUnsaved: "[ BORRADOR_SIN_PUBLICAR ]",
  },
}

function timeAgo(ts: number): string {
  const diff = Date.now() - ts
  const m = Math.floor(diff / 60000)
  const h = Math.floor(diff / 3600000)
  const d = Math.floor(diff / 86400000)
  if (d > 0) return `${d}d ago`
  if (h > 0) return `${h}h ago`
  return `${m}m ago`
}

type Props = {
  signalId: string
  initialSignalVersion: number
  initialBody: string
  authorWallet: string
  collaborationEnabled: boolean
  websocketUrl: string
  initialReplies: SignalReply[]
}

type PostReplyResponse = {
  reply?: SignalReply
  error?: string
  current_version?: number
}

export function SignalDetailClient({
  signalId,
  initialSignalVersion,
  initialBody,
  authorWallet,
  collaborationEnabled,
  websocketUrl,
  initialReplies,
}: Props) {
  const { address } = useWallet()
  const { lang } = useLang()
  const t = copy[lang] ?? copy.en
  const collaboration = useSignalCRDT(
    `signal:${signalId}`,
    collaborationEnabled ? websocketUrl : "",
    initialBody,
  )

  const [replies, setReplies] = useState<SignalReply[]>(initialReplies)
  const [signalVersion, setSignalVersion] = useState(initialSignalVersion)
  const [replyBody, setReplyBody] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [conflict, setConflict] = useState(false)
  const [publishedBody, setPublishedBody] = useState(initialBody)
  const [publishedVersion, setPublishedVersion] = useState(initialSignalVersion)
  const [publishing, setPublishing] = useState(false)
  const [publishMessage, setPublishMessage] = useState<string | null>(null)

  const baseInput =
    "w-full bg-transparent border border-[var(--color-border-tertiary)] font-mono text-[12px] text-foreground px-3 py-2 focus:outline-none focus:border-[#7F77DD] transition-colors placeholder:text-muted-foreground/40 resize-none"

  async function handleReply() {
    if (!address || !replyBody.trim()) return
    setError(null)
    setConflict(false)
    setBusy(true)
    try {
      const timestamp = Date.now()
      const replyBodyTrimmed = replyBody.trim()
      const signature = await signSignalPayload(
        { title: "", body: replyBodyTrimmed, timestamp },
        address,
      )
      const res = await fetch(`/api/signals/${signalId}/replies`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          body: replyBodyTrimmed,
          wallet: address,
          // TODO: replace provisional signature with Freighter signMessage when available
          signature: address,
          parent_version: signalVersion,
        }),
      })
      const data = (await res.json().catch(() => ({}))) as PostReplyResponse
      if (res.status === 409) {
        if (typeof data.current_version === "number") {
          setSignalVersion(data.current_version)
        }
        setConflict(true)
        return
      }
      if (!res.ok || !data.reply) {
        setError(data.error ?? "Reply failed")
        return
      }
      setReplies((prev) => [...prev, data.reply!])
      setReplyBody("")
    } catch {
      setError("Reply failed. Try again.")
    } finally {
      setBusy(false)
    }
  }

  async function publishCollaborativeDraft() {
    if (!address || address !== authorWallet || !collaboration.synced || !collaboration.text.trim()) return
    const previousPublishedBody = publishedBody
    setPublishMessage(null)
    setPublishing(true)
    setPublishedBody(collaboration.text)
    try {
      const timestamp = Date.now()
      const signature = await signSignalPayload({ title: "", body: collaboration.text, timestamp }, address)
      const response = await fetch(`/api/spike/signals/${signalId}`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "If-Match": `"${publishedVersion}"`,
        },
        body: JSON.stringify({ body: collaboration.text, wallet: address, signature, timestamp }),
      })
      const data = (await response.json().catch(() => ({}))) as {
        document?: { body: string; version: number }
        current_version?: number
      }
      if (response.status === 409) {
        setPublishedBody(previousPublishedBody)
        if (typeof data.current_version === "number") setPublishedVersion(data.current_version)
        setPublishMessage(t.collabConflict)
        return
      }
      if (!response.ok || !data.document) throw new Error("Signal publication failed")
      setPublishedBody(data.document.body)
      setPublishedVersion(data.document.version)
      setPublishMessage(t.collabSaved)
    } catch {
      setPublishedBody(previousPublishedBody)
      setPublishMessage(t.collabOffline)
    } finally {
      setPublishing(false)
    }
  }

  return (
    <div className="mt-6 flex flex-col gap-4">
      {collaborationEnabled && websocketUrl && address === authorWallet && (
        <section className="border border-[var(--color-border-tertiary)] p-4 flex flex-col gap-3">
          <div className="font-mono text-[9px] uppercase tracking-[0.18em] text-muted-foreground/60">
            {t.collabLabel} · v{publishedVersion}
          </div>
          <textarea
            rows={6}
            maxLength={20_000}
            value={collaboration.text}
            onChange={(event) => collaboration.replaceText(event.target.value)}
            disabled={!collaboration.synced || publishing}
            className={baseInput}
            aria-label={t.collabLabel}
          />
          <div className="flex items-center gap-3">
            <span className="font-mono text-[9px] text-muted-foreground/60" role="status">
              {!collaboration.connected
                ? t.collabOffline
                : !collaboration.synced
                  ? t.collabSyncing
                  : publishMessage ?? (collaboration.text === publishedBody ? t.collabSaved : t.collabUnsaved)}
            </span>
            <button
              type="button"
              disabled={!collaboration.synced || publishing || collaboration.text === publishedBody}
              onClick={publishCollaborativeDraft}
              className="ml-auto border border-[#534AB7] bg-[#534AB7]/10 px-4 py-1.5 font-mono text-[10px] uppercase tracking-widest text-[#7F77DD] hover:bg-[#534AB7]/20 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {publishing ? t.collabPublishing : t.collabPublish}
            </button>
          </div>
        </section>
      )}

      <div className="font-mono text-[9px] uppercase tracking-[0.18em] text-muted-foreground/60">
        {t.replies} ({replies.length})
      </div>

      {replies.length === 0 ? (
        <div className="py-4 text-center font-mono text-[11px] text-muted-foreground/50">
          {t.noReplies}
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {replies.map((r) => (
            <div
              key={r.id}
              className="border border-[var(--color-border-tertiary)] p-4 flex flex-col gap-2"
              style={{ background: "var(--color-background-primary)" }}
            >
              <div className="flex items-center gap-2 flex-wrap">
                <WalletAvatar
                  wallet={r.author_wallet}
                  displayName={r.author_display}
                  size={24}
                />
                <span className="font-mono text-[10px] font-medium text-foreground">
                  {r.author_display}
                </span>
                <span
                  className="font-mono text-[8px] px-1 py-0.5"
                  style={
                    r.signature_verified
                      ? { background: "#E1F5EE", color: "#0F6E56" }
                      : { background: "#EEEDFE", color: "#534AB7" }
                  }
                >
                  {r.signature_verified ? t.verifiedBadge : t.walletBadge}
                </span>
                <span className="ml-auto font-mono text-[9px] text-muted-foreground/40">
                  {timeAgo(r.created_at)}
                </span>
              </div>
              <p className="font-mono text-[11px] text-muted-foreground leading-relaxed whitespace-pre-wrap">
                {r.body}
              </p>
            </div>
          ))}
        </div>
      )}

      {/* Reply form */}
      <div className="mt-2 border-t border-[var(--color-border-tertiary)] pt-4">
        {!address ? (
          <div className="py-4 text-center font-mono text-[10px] tracking-widest text-muted-foreground">
            {t.noWallet}
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <textarea
              rows={3}
              maxLength={500}
              value={replyBody}
              onChange={(e) => setReplyBody(e.target.value)}
              placeholder={t.placeholder}
              className={baseInput}
            />
            {error && (
              <p className="font-mono text-[10px] text-destructive">{error}</p>
            )}
            {conflict && (
              <p className="font-mono text-[10px] text-[#7F77DD]">{t.conflict}</p>
            )}
            <button
              type="button"
              disabled={busy || replyBody.trim().length === 0}
              onClick={handleReply}
              className="self-end border border-[#534AB7] bg-[#534AB7]/10 px-5 py-1.5 font-mono text-[10px] uppercase tracking-widest text-[#7F77DD] hover:bg-[#534AB7]/20 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
            >
              {busy ? t.ctaBusy : t.cta}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
