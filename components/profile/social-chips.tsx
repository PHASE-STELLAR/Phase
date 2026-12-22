"use client"

import { useState } from "react"

export type ProfileSocials = {
  display_name?: string | null
  twitter?: string | null
  discord?: string | null
  telegram?: string | null
}

export type ProfileData = ProfileSocials & {
  avatar_token_id?: number
  avatar_image_url?: string
  version?: number
  completeness?: { score: number; completedFields: number; totalFields: number }
}

function SocialChip({
  bg,
  label,
  href,
  onCopy,
}: {
  bg: string
  label: string
  href?: string
  onCopy?: () => void
}) {
  const chip = (
    <span
      className="inline-flex h-[14px] w-[14px] items-center justify-center rounded-[2px] shrink-0"
      style={{ background: bg, fontSize: "7px", color: "#fff", fontWeight: 700, lineHeight: 1 }}
    >
      {label}
    </span>
  )
  if (href) {
    return (
      <a href={href} target="_blank" rel="noopener noreferrer" className="flex items-center gap-1 hover:opacity-80 transition-opacity">
        {chip}
      </a>
    )
  }
  return (
    <button type="button" onClick={onCopy} className="flex items-center gap-1 hover:opacity-80 transition-opacity">
      {chip}
    </button>
  )
}

export function SocialChips({
  profile,
  showLabel = false,
}: {
  profile: ProfileSocials
  showLabel?: boolean
}) {
  const [discordCopied, setDiscordCopied] = useState(false)

  function copyDiscord() {
    if (!profile.discord) return
    void navigator.clipboard.writeText(profile.discord).then(() => {
      setDiscordCopied(true)
      setTimeout(() => setDiscordCopied(false), 2000)
    })
  }

  const hasSocials = profile.twitter || profile.discord || profile.telegram
  if (!hasSocials) return <span className="font-mono text-[9px] text-zinc-700">—</span>

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
      {profile.twitter && (
        <div className="flex items-center gap-1">
          <SocialChip
            bg="#000"
            label="𝕏"
            href={`https://twitter.com/${profile.twitter.replace(/^@/, "")}`}
          />
          {showLabel && (
            <span className="font-mono text-[9px] text-zinc-500">{profile.twitter}</span>
          )}
        </div>
      )}
      {profile.discord && (
        <div className="flex items-center gap-1">
          <SocialChip
            bg="#5865F2"
            label="DC"
            onCopy={copyDiscord}
          />
          {showLabel && (
            <span className="font-mono text-[9px] text-zinc-500">
              {discordCopied ? "[ COPIED ]" : profile.discord}
            </span>
          )}
        </div>
      )}
      {profile.telegram && (
        <div className="flex items-center gap-1">
          <SocialChip
            bg="#0088cc"
            label="TG"
            href={`https://t.me/${profile.telegram.replace(/^@/, "")}`}
          />
          {showLabel && (
            <span className="font-mono text-[9px] text-zinc-500">{profile.telegram}</span>
          )}
        </div>
      )}
    </div>
  )
}
