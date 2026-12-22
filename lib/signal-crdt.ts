/**
 * Yjs-based CRDT collaborative lore drafting for signals.
 *
 * This module is the client-safe half of the collaborative layer: it only
 * imports `yjs`, so browser hooks and server routes share one definition of
 * the document. Persistence lives in `lib/signal-crdt-store.ts`.
 *
 * ## Document shape
 *
 *     root (Y.Doc)
 *      └─ "lore" (Y.Map)
 *          ├─ "title" (Y.Text)
 *          └─ "body"  (Y.Text)
 *
 * Both fields are `Y.Text` rather than plain strings: a `Y.Map` set is
 * last-writer-wins per key, while `Y.Text` operations are commutative, so
 * concurrent appends/interleaved edits converge instead of clobbering.
 *
 * ## Draft vs committed lore
 *
 * The CRDT owns a *draft* only. A merged draft is promoted to a committed
 * revision through `PUT /api/signals/[id]`, which still requires `If-Match`
 * and snapshots the previous title/body into `signal_versions`. The CRDT never
 * writes the `signals` row directly.
 */
import * as Y from "yjs"

/** Root map name inside the Y.Doc. */
export const SIGNAL_LORE_ROOT = "lore"
export const SIGNAL_LORE_FIELDS = ["title", "body"] as const
export type SignalLoreField = (typeof SIGNAL_LORE_FIELDS)[number]
export type SignalLoreSnapshot = { title: string; body: string }

export const EMPTY_LORE: SignalLoreSnapshot = { title: "", body: "" }

/** A Yjs update as it crosses the wire: base64, so JSON payloads stay text. */
export type SignalLoreUpdate = string

export function createSignalLoreDoc(): Y.Doc {
  const doc = new Y.Doc()
  doc.getMap<Y.Text>(SIGNAL_LORE_ROOT)
  return doc
}

/** The `lore` root map, created on first access. */
export function signalLoreRoot(doc: Y.Doc): Y.Map<Y.Text> {
  return doc.getMap<Y.Text>(SIGNAL_LORE_ROOT)
}

function signalLoreText(doc: Y.Doc, field: SignalLoreField): Y.Text {
  const root = signalLoreRoot(doc)
  let text = root.get(field)
  if (!text) {
    text = new Y.Text()
    root.set(field, text)
  }
  return text
}

export function readSignalLore(doc: Y.Doc): SignalLoreSnapshot {
  const root = signalLoreRoot(doc)
  return {
    title: root.get("title")?.toString() ?? "",
    body: root.get("body")?.toString() ?? "",
  }
}

/**
 * Seeds a document's text for a field when it is still empty. Refuses to touch
 * a field that already has content, so seeding a replica that has already
 * received a peer's edits can never clobber them.
 */
export function seedSignalLoreField(
  doc: Y.Doc,
  field: SignalLoreField,
  value: string,
): boolean {
  const text = signalLoreText(doc, field)
  if (text.length > 0) return false
  if (value.length > 0) text.insert(0, value)
  return true
}

export function seedSignalLore(doc: Y.Doc, snapshot: Partial<SignalLoreSnapshot>): void {
  for (const field of SIGNAL_LORE_FIELDS) {
    const value = snapshot[field]
    if (typeof value === "string") seedSignalLoreField(doc, field, value)
  }
}

/**
 * Applies a textarea edit as the *minimal* change to the underlying `Y.Text`
 * rather than replacing the whole value.
 *
 * If two co-authors each replaced the whole body, the second delete could
 * cancel the first author's inserted characters. Diffing the common prefix and
 * suffix touches only the changed span, so two concurrent appends become two
 * independent inserts that both survive the merge.
 */
export function editSignalLoreField(
  doc: Y.Doc,
  field: SignalLoreField,
  next: string,
): boolean {
  const text = signalLoreText(doc, field)
  const current = text.toString()
  if (current === next) return false

  const maxPrefix = Math.min(current.length, next.length)
  let prefix = 0
  while (prefix < maxPrefix && current[prefix] === next[prefix]) prefix++

  const maxSuffix = Math.min(current.length - prefix, next.length - prefix)
  let suffix = 0
  while (
    suffix < maxSuffix &&
    current[current.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) {
    suffix++
  }

  const removeFrom = prefix
  const removeTo = current.length - suffix
  if (removeTo > removeFrom) text.delete(removeFrom, removeTo - removeFrom)
  const insertFrom = prefix
  const insertTo = next.length - suffix
  if (insertTo > insertFrom) text.insert(insertFrom, next.slice(insertFrom, insertTo))
  return true
}

// ── Encoding ───────────────────────────────────────────────────────────────
// Base64 keeps payloads JSON-safe. Chunked String.fromCharCode avoids blowing
// the argument limit on long documents.

const CHUNK = 0x8000

export function encodeSignalLoreBytes(bytes: Uint8Array): SignalLoreUpdate {
  let binary = ""
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return btoa(binary)
}

export function decodeSignalLoreBytes(value: SignalLoreUpdate): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

export function encodeSignalLoreUpdate(update: Uint8Array): SignalLoreUpdate {
  return encodeSignalLoreBytes(update)
}

export function decodeSignalLoreUpdate(value: SignalLoreUpdate): Uint8Array {
  return decodeSignalLoreBytes(value)
}

/** Full document state as a single update — the bootstrap a new replica loads. */
export function encodeSignalLoreDoc(doc: Y.Doc): SignalLoreUpdate {
  return encodeSignalLoreBytes(Y.encodeStateAsUpdate(doc))
}

/** The doc's state vector: a compact "which operations do I already have" digest. */
export function encodeSignalLoreStateVector(doc: Y.Doc): SignalLoreUpdate {
  return encodeSignalLoreBytes(Y.encodeStateVector(doc))
}

/** True when `bytes` is a well-formed Yjs update (applies cleanly to a fresh doc). */
export function isSignalLoreUpdateValid(bytes: Uint8Array): boolean {
  try {
    Y.applyUpdate(new Y.Doc(), bytes)
    return true
  } catch {
    return false
  }
}

/** True when `value` decodes to a well-formed Yjs state vector. */
export function isSignalLoreStateVectorValid(value: SignalLoreUpdate): boolean {
  try {
    Y.decodeStateVector(decodeSignalLoreBytes(value))
    return true
  } catch {
    return false
  }
}

export function applySignalLoreUpdateBytes(doc: Y.Doc, update: Uint8Array): void {
  Y.applyUpdate(doc, update)
}

export function applySignalLoreUpdate(doc: Y.Doc, update: SignalLoreUpdate): void {
  Y.applyUpdate(doc, decodeSignalLoreUpdate(update))
}

export function encodeSignalLoreUpdates(updates: Uint8Array[]): SignalLoreUpdate {
  return encodeSignalLoreBytes(Y.mergeUpdates(updates))
}

/** Collapses many updates into one. Merge is commutative, so order is irrelevant. */
export function mergeSignalLoreUpdates(updates: SignalLoreUpdate[]): SignalLoreUpdate {
  return encodeSignalLoreUpdates(updates.map(decodeSignalLoreUpdate))
}

/**
 * Applies a textarea edit and returns the Yjs update it produced, or `null` when
 * the document was unchanged.
 */
export function captureSignalLoreEdit(
  doc: Y.Doc,
  field: SignalLoreField,
  next: string,
): SignalLoreUpdate | null {
  const before = Y.encodeStateVector(doc)
  if (!editSignalLoreField(doc, field, next)) return null
  return encodeSignalLoreBytes(Y.encodeStateAsUpdate(doc, before))
}

// ── Convergence ────────────────────────────────────────────────────────────

/**
 * True when `doc` already holds every operation in `update` — i.e. applying
 * `update` to `doc` would teach it nothing. The update is applied to a clone
 * so bare deltas are checked relative to their base operations.
 */
export function signalLoreIsUpToDate(doc: Y.Doc, update: Uint8Array): boolean {
  const probe = new Y.Doc()
  Y.applyUpdate(probe, Y.encodeStateAsUpdate(doc))
  const before = Y.decodeStateVector(Y.encodeStateVector(doc))
  Y.applyUpdate(probe, update)
  const after = Y.decodeStateVector(Y.encodeStateVector(probe))
  for (const [client, clock] of after) {
    if ((before.get(client) ?? 0) < clock) return false
  }
  return true
}

/**
 * Exchanges everything both ways and reports whether the two replicas ended up
 * with identical rendered lore. Applying the pair in opposite orders must
 * produce identical text for a correct CRDT.
 */
export function signalLoreConverges(left: Y.Doc, right: Y.Doc): boolean {
  const forward = new Y.Doc()
  Y.applyUpdate(forward, Y.encodeStateAsUpdate(left))
  Y.applyUpdate(forward, Y.encodeStateAsUpdate(right))

  const reversed = new Y.Doc()
  Y.applyUpdate(reversed, Y.encodeStateAsUpdate(right))
  Y.applyUpdate(reversed, Y.encodeStateAsUpdate(left))

  const a = readSignalLore(forward)
  const b = readSignalLore(reversed)
  return a.title === b.title && a.body === b.body
}
