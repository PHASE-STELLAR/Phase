"use client"

import { SocialChips } from "@/components/profile/social-chips"
import type { getProfileCopy } from "@/components/profile/profile-copy"

type Copy = ReturnType<typeof getProfileCopy>
type ProfileSocials = { display_name?: string | null; twitter?: string | null; discord?: string | null; telegram?: string | null }
type SocialField = keyof ProfileSocials

export function ProfileSocialSection({ profile, form, editing, saving, saveMsg, t, onEdit, onSave, onCancel, onChange }: {
  profile: ProfileSocials
  form: ProfileSocials
  editing: boolean
  saving: boolean
  saveMsg: string
  t: Copy
  onEdit: () => void
  onSave: () => void
  onCancel: () => void
  onChange: (key: SocialField, value: string) => void
}) {
  const fields: { key: SocialField; label: string; ph: string }[] = [
    { key: "display_name", label: t.displayName, ph: t.placeholder.displayName },
    { key: "twitter", label: t.twitter, ph: t.placeholder.twitter },
    { key: "discord", label: t.discord, ph: t.placeholder.discord },
    { key: "telegram", label: t.telegram, ph: t.placeholder.telegram },
  ]
  return (
    <div className="px-5 py-3 border-b border-violet-800/20">
      <div className="flex items-center justify-between mb-2">
        <span className="font-mono text-[8px] uppercase tracking-widest text-zinc-600">{t.socialLabel}</span>
        {!editing && <div className="flex items-center gap-3">
          {saveMsg && <span className="font-mono text-[8px] text-violet-500">{saveMsg}</span>}
          <button type="button" onClick={onEdit} className="font-mono text-[8px] uppercase tracking-widest text-zinc-600 hover:text-violet-400 transition-colors">{t.edit}</button>
        </div>}
      </div>
      {!editing ? <SocialChips profile={profile} /> : <div className="space-y-1.5">
        {fields.map(({ key, label, ph }) => <div key={key} className="flex items-center gap-2">
          <label className="w-20 shrink-0 font-mono text-[8px] uppercase tracking-widest text-zinc-600">{label}</label>
          <input type="text" value={form[key] ?? ""} onChange={(event) => onChange(key, event.target.value)} placeholder={ph} className="flex-1 h-8 border border-zinc-700 bg-zinc-900 px-2 font-mono text-[11px] text-zinc-200 placeholder:text-zinc-700 focus:outline-none focus:border-violet-600 transition-colors" maxLength={40} />
        </div>)}
        <div className="flex items-center gap-3 pt-1">
          <button type="button" onClick={onSave} disabled={saving} className="font-mono text-[8px] uppercase tracking-widest text-violet-400 hover:text-violet-200 transition-colors disabled:opacity-50">{saving ? t.saving : t.save}</button>
          <button type="button" onClick={onCancel} className="font-mono text-[8px] uppercase tracking-widest text-zinc-600 hover:text-zinc-400 transition-colors">{t.cancel}</button>
        </div>
      </div>}
    </div>
  )
}
