import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, UiCopyArgs } from 'claude-code'

type Surface = UiCopyArgs['surface']

import type { TxCleanup, TxGroup, TxPending, TxRow, TxScan, TxTone } from '../types'

const PANE = 'transcripts'
const DAY = 86_400_000
const DEFAULT_DAYS = 30
// 'default' sits where 30 would: it is the 30 days Claude Code uses when nothing is set.
const PRESETS = [7, 14, 'default', 60, 90, 180, 365] as const
const PURPLE = '#a371f7'
/** The Auto-delete policy header: a dimmer purple, so it reads apart from the transcript groups. */
const DIM_PURPLE = '#7d5bb5'
const AMBER = '#d29922'
const GREEN = '#3fb950'
const DELETE_KEY = 'hk-delete'
const COPY_KEY = 'hk-copy'
/** The hotkey buttons act on the highlight, so they never take it. */
const HOTKEYS: readonly string[] = [DELETE_KEY, COPY_KEY]
/** How long a status line stays: a done line, a quick check, a warning (busy and failed lines stay). */
const DONE_MS = 8_000
const CHECKED_MS = 3_000
const WARN_MS = 6_000
const TONE_COLOR: Record<TxTone, string> = { busy: 'yellow', ok: GREEN, warn: AMBER, error: 'red' }
/** Kept in the collapsed list while the Auto-delete section is open (it starts closed). */
const AUTO_OPEN = 'auto:open'

const GROUPS: readonly { id: TxGroup; label: string; noun: string }[] = [
  { id: 'cli', label: 'CLI', noun: 'CLI' },
  { id: 'vscode', label: 'VS Code', noun: 'VS Code' },
  { id: 'desktop', label: 'Desktop app (Code tab)', noun: 'desktop app' },
  { id: 'cowork', label: 'Cowork (local)', noun: 'Cowork' },
  { id: 'other', label: 'Other / leftovers', noun: 'other' },
]

// Change a tag when that value's fields change: it declines what an earlier version stored.
const scanAtom = atom({ plugin: 'transcripts', key: 'scan' } as const, null, { shape: 'scan-1' })
const cleanupAtom = atom({ plugin: 'transcripts', key: 'cleanup' } as const, null, { shape: 'cleanup-1' })
const collapsedAtom = atom({ plugin: 'transcripts', key: 'collapsed' } as const, [], { shape: 'collapsed-1' })
const selectedAtom = atom({ plugin: 'transcripts', key: 'selected' } as const, null, { shape: 'selected-1' })
const pendingAtom = atom({ plugin: 'transcripts', key: 'pending' } as const, null, { shape: 'pending-2' })
const focusedAtom = atom({ plugin: 'transcripts', key: 'focused' } as const, null, { shape: 'focused-1' })
const flashAtom = atom({ plugin: 'transcripts', key: 'flash' } as const, null, { shape: 'flash-1' })
const deletingAtom = atom({ plugin: 'transcripts', key: 'deleting' } as const, [], { shape: 'deleting-1' })

type DeleteResult = {
  deleted: string[]
  skipped: { path: string; reason: string }[]
  tombstoned: number
  freedBytes: number
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err))
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const isDeletable = (r: TxRow) => !r.isLive && !r.isProtected

function size(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1048576).toFixed(1)} MB`
  return `${(bytes / 1073741824).toFixed(2)} GB`
}

function ago(ms: number, now: number): string {
  const hours = (now - ms) / 3_600_000
  if (hours < 1) return 'now'
  if (hours < 24) return `${Math.floor(hours)}h`
  const days = hours / 24
  if (days < 14) return `${Math.floor(days)}d`
  if (days < 60) return `${Math.floor(days / 7)}w`
  return `${Math.floor(days / 30)}mo`
}

function day(ms: number): string {
  if (!ms) return '?'
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function fit(text: string, width: number): string {
  const one = text.replace(/\s+/g, ' ').trim() || '(untitled)'
  const room = Math.max(8, width)
  return one.length <= room ? one.padEnd(room) : `${one.slice(0, room - 1)}…`
}

async function runScript($: EngineInterface, script: 'scan.ps1' | 'delete.ps1', stdin?: string): Promise<unknown> {
  const argv = [
    'powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', `${$.plugin.root}/scripts/${script}`,
  ]
  const ran = await $.process.run(argv, stdin === undefined ? { timeoutMs: 180_000 } : { stdin, timeoutMs: 180_000 })
  if (ran.exitCode !== 0) {
    const why = (ran.stderr || ran.stdout).trim().split(/\r?\n/).slice(0, 3).join(' ')
    throw new Error(why || `${script} exited with ${ran.exitCode}`)
  }
  return JSON.parse(ran.stdout)
}

function normalize(raw: unknown): TxScan {
  const scan = (raw ?? {}) as Partial<TxScan>
  const list = <T,>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : v == null ? [] : [v as T])
  return {
    scannedAt: Number(scan.scannedAt) || Date.now(),
    desktopRunning: Boolean(scan.desktopRunning),
    errors: list<string>(scan.errors),
    rows: list<Partial<TxRow>>(scan.rows).map(r => ({
      key: String(r.key),
      group: (r.group ?? 'other') as TxGroup,
      kind: r.kind ?? 'code',
      title: String(r.title ?? '(untitled)'),
      ids: list<string>(r.ids).filter(Boolean),
      cwd: String(r.cwd ?? ''),
      bytes: Number(r.bytes) || 0,
      mtimeMs: Number(r.mtimeMs) || 0,
      createdMs: Number(r.createdMs) || 0,
      isLive: Boolean(r.isLive),
      inSidebar: Boolean(r.inSidebar),
      isArchived: Boolean(r.isArchived),
      isProtected: Boolean(r.isProtected),
      paths: list<string>(r.paths).filter(Boolean),
      records: list<{ json: string; uuid: string }>(r.records).filter(x => x && x.json && x.uuid),
    })),
  }
}

async function readCleanup($: EngineInterface): Promise<TxCleanup> {
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  return {
    effective: num(await $.settings.read({ key: 'cleanupPeriodDays' })),
    user: num(await $.settings.read({ key: 'cleanupPeriodDays', source: 'user' })),
  }
}

/** Moves the pane's highlight; quietly does nothing when the pane does not hold the keys. */
async function focusOn($: EngineInterface, key: string): Promise<void> {
  try {
    await $.ui.focus({ requestId: PANE, key })
  } catch {
    // the ring stays where it was
    return
  }
  // Remembered here too, not only in the ui.focus hook: `d` acts on it next, and the
  // mod's own call need not pass through its own hook.
  if (!HOTKEYS.includes(key)) await update($, focusedAtom, () => key)
}

async function scrollPane($: EngineInterface, to: 'start' | { key: string }): Promise<void> {
  try {
    await $.ui.scroll({ in: PANE, to })
  } catch {
    // The action still works on surfaces that cannot scroll.
  }
}

/** Bring a top action into view without leaving a hidden session targeted by d. */
async function revealAction($: EngineInterface, key: 'refresh' | 'purge'): Promise<void> {
  await update($, focusedAtom, () => null)
  await focusOn($, key)
  await scrollPane($, 'start')
}

/** The sessions the pane lists: the last scan, less those being deleted. */
async function shownRows($: EngineInterface): Promise<TxRow[]> {
  const [scan, deleting] = await Promise.all([read($, scanAtom), read($, deletingAtom)])
  return (scan?.rows ?? []).filter(r => !deleting.includes(r.key))
}

const byNewest = (a: TxRow, b: TxRow) => b.mtimeMs - a.mtimeMs

// The pending auto-clear of the status line; a newer line cancels the older one's.
let flashTimer: { cancel: () => void } | null = null
let lastFlashId = 0

/**
 * Shows a status line under the pane element `at`, in place of any other: busy (yellow) and
 * error (red) lines stay until the next one; ok (green) and warn (amber) lines clear themselves.
 */
async function flash($: EngineInterface, at: string, text: string, tone: TxTone, ms?: number): Promise<number> {
  flashTimer?.cancel()
  flashTimer = null
  const id = (lastFlashId = Math.max(lastFlashId + 1, Date.now()))
  await update($, flashAtom, () => ({ id, at, text, tone }))
  const stay = ms ?? (tone === 'ok' ? DONE_MS : tone === 'warn' ? WARN_MS : null)
  if (stay !== null) {
    flashTimer = $.clock.after(stay, () => {
      flashTimer = null
      void clearFlash($, id)
    })
  }
  return id
}

/** Clears the status line, unless a newer one has taken its place. */
async function clearFlash($: EngineInterface, id: number): Promise<void> {
  await update($, flashAtom, f => (f?.id === id ? null : f))
}

// Bumped when a delete is asked for and when one finishes: a scan begun before then may still list
// what was deleted, so its rows are dropped (the scan that follows the deletes replaces them).
let edits = 0
let isRefreshing = false

/**
 * Scans the transcripts again. `open` and `refresh` show "Scanning…" at the top, and a refresh
 * then says it is done; `quiet`, the refresh after deletes, shows nothing and blocks nothing.
 */
async function rescan($: EngineInterface, mode: 'open' | 'refresh' | 'quiet'): Promise<void> {
  const isQuiet = mode === 'quiet'
  if (!isQuiet && isRefreshing) return
  if (!isQuiet) isRefreshing = true
  const startedAt = edits
  // "Scanning…" sits at the top, under the help line; what the scan found goes under Refresh.
  const id = isQuiet ? null : await flash($, 'top', 'Scanning…', 'busy')
  try {
    if (mode === 'refresh') {
      await revealAction($, 'refresh')
      await dismissPurge($)
    }
    const scan = normalize(await runScript($, 'scan.ps1'))
    const cleanup = await readCleanup($)
    await update($, cleanupAtom, () => cleanup)
    if (edits === startedAt) await update($, scanAtom, () => scan)
    if (isQuiet) return
    if (scan.errors.length > 0) {
      await flash($, 'refresh', `Scan warnings: ${scan.errors.slice(0, 2).join('; ')}`, 'warn')
    } else if (mode === 'refresh') {
      await flash($, 'refresh', `✓ Refreshed: ${plural(scan.rows.length, 'session')}.`, 'ok', CHECKED_MS)
    } else if (id !== null) {
      await clearFlash($, id)
    }
  } catch (err) {
    if (!isQuiet) await flash($, 'refresh', `Scan failed: ${message(err)}`, 'error')
  } finally {
    if (!isQuiet) isRefreshing = false
  }
}

// Deletes run one at a time, in the order asked; a session leaves the list as soon as it is asked for.
let queue: Promise<void> = Promise.resolve()
/** Sessions asked to be deleted whose delete has not finished. */
const inFlight = new Set<string>()

/** The deletes asked for since the queue was last empty, summed up in the one line under them. */
type Batch = {
  /** The element the line is drawn under: the latest delete's. */
  at: string
  asked: TxRow[]
  finished: number
  deleted: number
  freed: number
  tombstoned: number
  skipped: string[]
  errors: string[]
}
let batch: Batch | null = null

/** A title cut to fit a status line. */
function short(title: string): string {
  const one = title.replace(/\s+/g, ' ').trim() || '(untitled)'
  return one.length <= 48 ? one : `${one.slice(0, 47)}…`
}

function deletingText(b: Batch): string {
  const only = b.asked.length === 1 ? b.asked[0] : undefined
  if (only) return `Deleting "${short(only.title)}"…`
  return `Deleting ${b.asked.length} sessions…${b.finished > 0 ? ` ${b.finished} done` : ''}`
}

function doneText(b: Batch, desktopRunning: boolean): string {
  if (b.errors.length > 0) {
    const failed = b.asked.length - b.deleted
    return b.deleted > 0 ? `Deleted ${b.deleted}; ${failed} failed: ${b.errors[0]}` : `Delete failed: ${b.errors[0]}`
  }
  const only = b.asked.length === 1 ? b.asked[0] : undefined
  const what = only ? `"${short(only.title)}"` : plural(b.deleted, 'session')
  let text = `${b.at === 'purge' ? '✓ Clean up done. Deleted' : '✓ Deleted'} ${what}, freed ${size(b.freed)}.`
  if (b.tombstoned > 0) {
    text += only ? ' It also left the desktop sidebar' : ` ${b.tombstoned} also left the desktop sidebar`
    text += desktopRunning ? ` (restart the desktop app if it still lists ${only ? 'it' : 'them'}).` : '.'
  }
  if (b.skipped.length > 0) text += ` Skipped ${b.skipped.length}: ${b.skipped[0]}.`
  return text
}

/**
 * Deletes `rows` without asking. The highlight moves to `focusTo` first, so it never sits on a row
 * as the row vanishes; the rows leave the list at once, and the line under `at` follows the work.
 */
async function deleteSessions($: EngineInterface, rows: readonly TxRow[], at: string, focusTo: string): Promise<void> {
  await focusOn($, focusTo)
  await update($, pendingAtom, () => null)
  const list = rows.filter(r => isDeletable(r) && !inFlight.has(r.key))
  if (list.length === 0) return
  const keys = list.map(r => r.key)
  for (const key of keys) inFlight.add(key)
  edits++
  await update($, selectedAtom, s => (s !== null && keys.includes(s) ? null : s))
  await update($, deletingAtom, d => [...d, ...keys])
  const b = (batch ??= { at, asked: [], finished: 0, deleted: 0, freed: 0, tombstoned: 0, skipped: [], errors: [] })
  b.at = at
  b.asked.push(...list)
  await flash($, at, deletingText(b), 'busy')
  // Not awaited: the next press need not wait for this delete to finish.
  queue = queue.then(() => runDelete($, list)).catch(() => undefined)
}

async function runDelete($: EngineInterface, rows: readonly TxRow[]): Promise<void> {
  const keys = rows.map(r => r.key)
  let result: DeleteResult | null = null
  let failure = ''
  try {
    const request = { paths: rows.flatMap(r => r.paths), records: rows.flatMap(r => r.records) }
    result = (await runScript($, 'delete.ps1', JSON.stringify(request))) as DeleteResult
  } catch (err) {
    failure = message(err)
  }
  for (const key of keys) inFlight.delete(key)
  edits++
  // Done: out of the scan. Failed: back in the list. The scan after the deletes corrects either.
  if (result) {
    await update($, scanAtom, s => (s === null ? s : { ...s, rows: s.rows.filter(r => !keys.includes(r.key)) }))
  }
  await update($, deletingAtom, d => d.filter(k => !keys.includes(k)))
  const b = batch
  if (b === null) return
  b.finished += rows.length
  if (result) {
    b.deleted += rows.length
    b.freed += Number(result.freedBytes) || 0
    b.tombstoned += Number(result.tombstoned) || 0
    if (Array.isArray(result.skipped)) b.skipped.push(...result.skipped.map(s => s.reason))
  } else {
    b.errors.push(failure)
  }
  if (inFlight.size > 0) {
    await flash($, b.at, deletingText(b), 'busy')
    return
  }
  batch = null
  const scan = await read($, scanAtom)
  await flash($, b.at, doneText(b, scan?.desktopRunning === true), b.errors.length > 0 ? 'error' : 'ok')
  await rescan($, 'quiet')
}

/** Deletes one session at once: the highlight moves to the next in its group, the line sits where it was. */
async function deleteSession($: EngineInterface, row: TxRow): Promise<void> {
  const siblings = (await shownRows($)).filter(r => r.group === row.group).sort(byNewest)
  const at = siblings.findIndex(r => r.key === row.key)
  if (at < 0) return
  const above = at > 0 ? siblings[at - 1] : undefined
  const next = siblings[at + 1] ?? above
  const header = `grp-${row.group}`
  await deleteSessions($, [row], above ? `row-${above.key}` : header, next ? `row-${next.key}` : header)
}

/**
 * Where the highlight waits while a confirm comes or goes (`hold`, drawn throughout, so the
 * highlight is never on an element as it vanishes), and where Cancel puts it back (`back`).
 */
function anchors(p: NonNullable<TxPending>): { hold: string; back: string } {
  if (p.kind === 'purge') return { hold: 'purge', back: 'purge' }
  if (p.kind === 'group') return { hold: `grp-${p.group}`, back: `clear-${p.group}` }
  return { hold: `row-${p.key}`, back: `del-${p.key}` }
}

/** Shows a confirm and puts the highlight on its Cancel, so a stray Enter deletes nothing. */
async function ask($: EngineInterface, p: NonNullable<TxPending>, cancelKey: string): Promise<void> {
  await focusOn($, anchors(p).hold)
  await update($, pendingAtom, () => p)
  await focusOn($, cancelKey)
}

async function cancel($: EngineInterface): Promise<void> {
  const p = await read($, pendingAtom)
  if (!p) return
  const { hold, back } = anchors(p)
  await focusOn($, hold)
  await update($, pendingAtom, () => null)
  if (back !== hold) await focusOn($, back)
}

async function confirm($: EngineInterface): Promise<void> {
  const p = await read($, pendingAtom)
  if (!p || p.kind === 'purge') return
  const rows = await shownRows($)
  if (p.kind === 'row') {
    const row = rows.find(r => r.key === p.key)
    if (row) await deleteSession($, row)
    else await update($, pendingAtom, () => null)
    return
  }
  const at = `grp-${p.group}`
  await deleteSessions($, rows.filter(r => p.keys.includes(r.key)), at, at)
}

/** A new scan or policy invalidates the previous cleanup question. */
async function dismissPurge($: EngineInterface): Promise<void> {
  await update($, pendingAtom, p => p?.kind === 'purge' ? null : p)
}

/** Only a second Clean up press for the same set of transcripts confirms it. */
async function pressPurge($: EngineInterface, old: readonly TxRow[], days: number): Promise<void> {
  await revealAction($, 'purge')
  const pending = await read($, pendingAtom)
  const asked = new Set(pending?.kind === 'purge' ? pending.keys : [])
  if (old.length === 0) {
    await dismissPurge($)
    await flash($, 'purge', `✓ Checked: nothing is older than ${days} days.`, 'ok', CHECKED_MS)
  } else if (asked.size === old.length && old.every(r => asked.has(r.key))) {
    await deleteSessions($, old, 'purge', 'purge')
  } else {
    await update($, pendingAtom, () => ({ kind: 'purge', keys: old.map(r => r.key) }))
    await focusOn($, 'purge-no')
    // In a short pane, the question can sit below the fold even after scrolling to the top.
    await scrollPane($, { key: 'purge-no' })
    return
  }
  await scrollPane($, { key: 'status-purge' })
}

/** Copies `cd "<folder>"; claude --resume <id>` for a Code session, then closes its details box. */
async function copyResume($: EngineInterface, r: TxRow, surface: Surface): Promise<void> {
  const at = `row-${r.key}`
  const id = r.ids[0]
  if (r.kind !== 'code' || id === undefined) {
    await flash($, at, 'This session has no resume command (only Code sessions do).', 'warn')
    return
  }
  const where = r.cwd !== '' ? `cd "${r.cwd}"; ` : ''
  const copied = await $.ui.copy({ text: `${where}claude --resume ${id}`, surface })
  if (!copied.isCopied) {
    await flash($, at, 'Could not copy to the clipboard.', 'error')
    return
  }
  // Done with its details: the highlight goes back to the row first, then the box closes.
  if ((await read($, selectedAtom)) === r.key) {
    await focusOn($, at)
    await update($, selectedAtom, () => null)
  }
  await flash($, at, '✓ Copied the resume command.', 'ok', CHECKED_MS)
}

/** The `c` key: copies the resume command of the highlighted session. */
async function pressCopy($: EngineInterface, surface: Surface): Promise<void> {
  const rows = await shownRows($)
  const target = targetOf(await read($, focusedAtom), rows)
  const row = target?.kind === 'row' ? rows.find(r => r.key === target.key) : undefined
  if (!row) {
    await flash($, 'refresh', 'Highlight a session with the arrows, then press c to copy its resume command.', 'warn')
    return
  }
  await copyResume($, row, surface)
}

type Target = { kind: 'row'; key: string } | { kind: 'group'; group: TxGroup }

/** The session or group the highlighted element belongs to. */
function targetOf(element: string | null, rows: readonly TxRow[]): Target | null {
  if (element === null) return null
  for (const prefix of ['grp-', 'clear-', 'no-group-', 'yes-group-']) {
    const group = GROUPS.find(g => element === `${prefix}${g.id}`)
    if (group) return { kind: 'group', group: group.id }
  }
  for (const prefix of ['row-', 'del-', 'copy-', 'yes-', 'no-']) {
    if (!element.startsWith(prefix)) continue
    const key = element.slice(prefix.length)
    if (rows.some(r => r.key === key)) return { kind: 'row', key }
  }
  return null
}

const sameTarget = (p: NonNullable<TxPending>, t: Target) =>
  (p.kind === 'row' && t.kind === 'row' && p.key === t.key) ||
  (p.kind === 'group' && t.kind === 'group' && p.group === t.group)

/**
 * The `d` key: deletes the highlighted session at once; on a category it asks
 * first, and pressed again on the same thing, confirms.
 */
async function pressDelete($: EngineInterface): Promise<void> {
  const rows = await shownRows($)
  const target = targetOf(await read($, focusedAtom), rows)
  const pending = await read($, pendingAtom)
  if (target === null) {
    await flash($, 'refresh', 'Highlight a session or a category with the arrows, then press d.', 'warn')
    return
  }
  if (pending !== null && sameTarget(pending, target)) {
    await confirm($)
    return
  }
  if (target.kind === 'group') {
    const clearable = rows.filter(r => r.group === target.group && isDeletable(r))
    if (clearable.length === 0) await flash($, `grp-${target.group}`, 'Nothing in this category can be deleted.', 'warn')
    else await ask($, { kind: 'group', group: target.group, keys: clearable.map(r => r.key) }, `no-group-${target.group}`)
    return
  }
  const row = rows.find(r => r.key === target.key)
  if (!row) return
  if (row.isLive) {
    await flash($, `row-${row.key}`, 'This session is running. Close it before deleting.', 'warn')
    return
  }
  if (row.isProtected) {
    await flash($, `row-${row.key}`, 'Managed by the desktop app; delete it from there.', 'warn')
    return
  }
  await deleteSession($, row)
}

/** Sets the auto-delete period; says at once that it is saving, and says why when it fails. */
async function setDays($: EngineInterface, days: number | null): Promise<void> {
  await dismissPurge($)
  await flash($, 'auto', 'Saving…', 'busy')
  try {
    await writeDays($, days)
  } catch (err) {
    await flash($, 'auto', `The auto-delete period was not changed: ${message(err)}`, 'error')
  }
}

async function writeDays($: EngineInterface, days: number | null): Promise<void> {
  const home = await $.env.get('USERPROFILE')
  if (!home) {
    await flash($, 'auto', 'Could not find your home folder; the setting was not changed.', 'error')
    return
  }
  const path = `${home}\\.claude\\settings.json`
  let settings: Record<string, unknown> = {}
  if (await $.fs.exists(path)) {
    try {
      const parsed: unknown = JSON.parse(await $.fs.read(path))
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
      settings = parsed as Record<string, unknown>
    } catch (err) {
      await flash($, 'auto', `~/.claude/settings.json could not be read (${message(err)}); left unchanged.`, 'error')
      return
    }
  }
  if (days === null) delete settings.cleanupPeriodDays
  else settings.cleanupPeriodDays = days
  await $.fs.write(path, `${JSON.stringify(settings, null, 2)}\n`)
  const before = await read($, cleanupAtom)
  const isOverridden = before !== null && before.effective !== before.user
  await update($, cleanupAtom, () => ({ user: days, effective: isOverridden ? before.effective : days }))
  const what = days === null ? `reset to the default (${DEFAULT_DAYS} days)` : `set to ${days} days`
  await flash($, 'auto', `✓ Auto-delete period ${what}. It applies the next time Claude Code starts.`, 'ok')
}

async function setCustomDays($: EngineInterface, value: string): Promise<void> {
  const days = Number(value.trim())
  if (!/^\d+$/.test(value.trim()) || days < 1 || days > 36500) {
    await flash($, 'auto', 'Enter a whole number of days from 1 to 36500.', 'warn')
    return
  }
  await setDays($, days)
}

function tags(r: TxRow): string {
  // running and archived get colored badges of their own beside the title
  const out: string[] = []
  if (r.kind === 'sidebar-only') out.push('transcript gone')
  else if (r.group === 'desktop' && !r.inSidebar) out.push('not in sidebar')
  else if ((r.group === 'cli' || r.group === 'vscode' || r.group === 'other') && r.inSidebar) out.push('in sidebar')
  return out.length > 0 ? ` · ${out.join(', ')}` : ''
}

/** Cells the colored badges take, so the title leaves room for them. */
const badgeWidth = (r: TxRow) => (r.isArchived ? '[archived] '.length : 0) + (r.isLive ? '[running] '.length : 0)

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'transcripts',
      description: 'Browse, delete and auto-clean the session transcripts on this machine',
    })
    return next(e)
  })

  on('command.run', { command: 'transcripts' }, async $ => {
    await update($, pendingAtom, () => null)
    await update($, flashAtom, () => null)
    // A delete this module no longer runs (it was reloaded meanwhile): list those sessions again.
    await update($, deletingAtom, d => d.filter(key => inFlight.has(key)))
    // focus + closeOnEscape + holdToasts: the pane takes the keys as a dialog does,
    // so the arrows walk its buttons, Enter presses one and Esc closes it.
    // rows: inline, ask for room enough that the arrows walk the list rather than scroll it
    const opened = await $.ui.open({
      id: PANE, title: 'Transcripts', focus: true, closeOnEscape: true, holdToasts: true, rows: 28,
    })
    await rescan($, 'open')
    return { text: opened.isPlaced ? 'Opened the transcripts pane.' : 'The transcripts pane is waiting for room to open.' }
  })

  // Esc while a confirm is showing cancels the confirm; the next Esc closes the pane.
  on('ui.close', async ($, e, next) => {
    if (e.id !== PANE || e.origin.kind !== 'person') return next(e)
    if ((await read($, pendingAtom)) === null) return next(e)
    await cancel($)
    return { deny: 'Esc cancelled the pending delete; press Esc again to close.' }
  })

  // Remember the highlighted element (for `d` and the arrows) and keep it on screen.
  on('ui.focus', async ($, e, next) => {
    const moved = await next(e)
    // The person's moves name the element; a `$.ui.focus` call names it `key`.
    const shape = e as { element?: string; key?: string }
    const element = shape.element ?? shape.key
    if (e.requestId === PANE && element !== undefined && moved.deny === undefined) {
      if (!HOTKEYS.includes(element)) await update($, focusedAtom, () => element)
      await scrollPane($, { key: element })
    }
    return moved
  })

  // The pane's focusable elements in the order they are drawn, top to bottom (the render keeps it).
  let order: readonly string[] = []

  // ↑/↓ move the highlight one element, as Tab does, instead of scrolling the pane a row.
  // The wheel (it carries a pointer) and page keys (more than one row) still scroll.
  on('ui.scroll', async ($, e, next) => {
    if (e.requestId !== PANE || e.origin.kind !== 'person' || e.pointer !== undefined || Math.abs(e.by) !== 1) {
      return next(e)
    }
    const stops = order.filter(key => !HOTKEYS.includes(key))
    if (stops.length === 0) return next(e)
    const current = await read($, focusedAtom)
    const at = current === null ? -1 : stops.indexOf(current)
    const to = at < 0 ? 0 : Math.min(stops.length - 1, Math.max(0, at + Math.sign(e.by)))
    const key = stops[to]
    if (key === undefined) return next(e)
    await update($, focusedAtom, () => key)
    await focusOn($, key)
    return { deny: 'the arrows move the highlight in this pane' }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input } = $.ui.resolve(e)
    const [scan, cleanup, collapsed, selected, pending, deleting, status] = await Promise.all([
      read($, scanAtom), read($, cleanupAtom), read($, collapsedAtom), read($, selectedAtom),
      read($, pendingAtom), read($, deletingAtom), read($, flashAtom),
    ])
    const cols = Math.max(40, e.props.bodyColumns)
    const now = Date.now()
    const days = cleanup?.effective ?? DEFAULT_DAYS
    // Sessions being deleted are already gone from the list.
    const rows = (scan?.rows ?? []).filter(r => !deleting.includes(r.key))
    const total = rows.reduce((n, r) => n + r.bytes, 0)
    const cutoff = now - days * DAY
    const old = rows.filter(r => (r.kind === 'code' || r.kind === 'leftover') && isDeletable(r) && r.mtimeMs < cutoff)
    const oldBytes = old.reduce((n, r) => n + r.bytes, 0)
    const oldInSidebar = old.filter(r => r.inSidebar).length
    const pendingKey = pending?.kind === 'row' ? pending.key : null
    const source =
      cleanup?.user != null ? '' : cleanup?.effective != null ? ' (set by another settings file)' : ' (default)'
    const isAutoOpen = collapsed.includes(AUTO_OPEN)
    const byGroup = new Map(
      GROUPS.map(g => [g.id, rows.filter(r => r.group === g.id).sort(byNewest)] as const),
    )
    // The highlight starts on the newest session of the first open group.
    const firstOpen = GROUPS.find(g => !collapsed.includes(g.id) && (byGroup.get(g.id)?.length ?? 0) > 0)
    const startKey = firstOpen ? `row-${byGroup.get(firstOpen.id)?.[0]?.key}` : 'refresh'
    const start = (key: string) => (key === startKey ? { autoFocus: true as const } : {})
    // Every focusable element is named through `stop`, in drawing order, so the arrows can walk them.
    const drawn: string[] = []
    const stop = (key: string) => {
      drawn.push(key)
      return key
    }
    // The status line, drawn under the element it is about.
    const statusUnder = (at: string, indent = 0) =>
      status?.at === at && (
        <Box key={`status-${at}`} marginLeft={indent}>
          <Text color={TONE_COLOR[status.tone]}>{status.text}</Text>
        </Box>
      )

    const row = (r: TxRow) => {
      const isOpen = selected === r.key
      const meta = `${ago(r.mtimeMs, now)} · ${size(r.bytes)}${tags(r)}`
      const isCode = r.kind === 'code'
      const left = Math.round((r.mtimeMs + days * DAY - now) / DAY)
      return (
        <Box key={`r-${r.key}`} flexDirection="column">
          <Button
            key={stop(`row-${r.key}`)}
            plain
            {...start(`row-${r.key}`)}
            onPress={() => update($, selectedAtom, s => (s === r.key ? null : r.key))}
          >
            {`${isOpen ? '▾' : '▸'} ${fit(r.title, cols - meta.length - badgeWidth(r) - 5)} `}
            {r.isArchived && <Text color={AMBER}>[archived] </Text>}
            {r.isLive && <Text color={GREEN}>[running] </Text>}
            <Text dimColor>{meta}</Text>
          </Button>
          {isOpen && (
            <Box flexDirection="column" marginLeft={2} paddingX={1} borderStyle="round">
              <Text>{r.title}</Text>
              <Text dimColor>{`Last changed ${day(r.mtimeMs)} · started ${day(r.createdMs)} · ${size(r.bytes)}`}</Text>
              {r.cwd !== '' && <Text dimColor>{`Folder: ${r.cwd}`}</Text>}
              {r.ids.length > 0 && <Text dimColor>{`Session id: ${r.ids.join(', ')}`}</Text>}
              {isCode && !r.isLive && (
                <Text dimColor>
                  {left > 0
                    ? `Auto-deleted in about ${plural(left, 'day')} if it is not changed again.`
                    : 'Past the auto-delete period: removed the next time Claude Code starts.'}
                </Text>
              )}
              {r.kind === 'cowork' && <Text dimColor>Cowork sessions are not covered by the auto-delete period.</Text>}
              {r.inSidebar && r.kind !== 'cowork' && (
                <Text dimColor>{`In the desktop app's sidebar${r.isArchived ? ' (archived)' : ''}; deleting removes it there too.`}</Text>
              )}
              {r.group === 'desktop' && !r.inSidebar && (
                <Text dimColor>Not in the desktop sidebar (deleted there, or never listed).</Text>
              )}
              {r.isLive ? (
                <Text color="yellow">Running now. Close it (in the desktop app or its terminal) before deleting.</Text>
              ) : r.isProtected ? (
                <Text dimColor>Managed by the desktop app; delete it from there.</Text>
              ) : pendingKey === r.key ? (
                <Box flexDirection="column">
                  <Text>
                    {`Delete this session permanently? Removes ${plural(r.paths.length, 'file or folder', 'files and folders')}${r.records.length > 0 ? ' and its desktop sidebar entry' : ''}. This cannot be undone. Press d again or choose Delete to confirm.`}
                  </Text>
                  <Button key={stop(`no-${r.key}`)} label="Cancel" onPress={() => cancel($)} />
                  <Button key={stop(`yes-${r.key}`)} variant="primary" label="Delete" onPress={() => confirm($)} />
                </Box>
              ) : (
                <Box flexDirection="column">
                  <Button
                    key={stop(`del-${r.key}`)}
                    label="Delete…"
                    onPress={() => ask($, { kind: 'row', key: r.key }, `no-${r.key}`)}
                  />
                  {isCode && r.ids[0] !== undefined && (
                    <Button
                      key={stop(`copy-${r.key}`)}
                      label="Copy resume command"
                      onPress={pressed => copyResume($, r, pressed.surface)}
                    />
                  )}
                </Box>
              )}
            </Box>
          )}
          {statusUnder(`row-${r.key}`, 2)}
        </Box>
      )
    }

    const tree = (
      <Box flexDirection="column">
        <Text bold>{scan ? `${rows.length} sessions · ${size(total)}` : 'Not scanned yet'}</Text>
        {!e.props.isFocused && (
          <Text color={AMBER}>The keyboard is on the prompt: press ctrl+x tab (or click here) to use this pane.</Text>
        )}
        <Text dimColor>↑↓ or Tab move · Enter select · d delete · c copy resume · r refresh · x clean up · Esc cancel / close</Text>
        {statusUnder('top')}

        <Box flexDirection="column" marginTop={1}>
          <Button
            key={stop('auto')}
            plain
            onPress={() =>
              update($, collapsedAtom, c => (c.includes(AUTO_OPEN) ? c.filter(x => x !== AUTO_OPEN) : [...c, AUTO_OPEN]))
            }
          >
            <Text color={DIM_PURPLE} bold>{`${isAutoOpen ? '▾' : '▸'} Auto-delete policy`}</Text>
            <Text dimColor>{`  Code transcripts after ${days} days${source}`}</Text>
          </Button>
          {isAutoOpen && (
            <Box flexDirection="column" marginLeft={2}>
              {PRESETS.map(d =>
                d === 'default' ? (
                  <Button key={stop('days-default')} plain onPress={() => setDays($, null)}>
                    {`${cleanup?.user == null || cleanup.user === DEFAULT_DAYS ? '●' : '○'} ${DEFAULT_DAYS} days (default)`}
                  </Button>
                ) : (
                  <Button key={stop(`days-${d}`)} plain onPress={() => setDays($, d)}>
                    {`${cleanup?.user === d ? '●' : '○'} ${d} days`}
                  </Button>
                ),
              )}
              <Input
                key={stop('days-custom')}
                label="Custom days"
                placeholder="e.g. 45"
                submitLabel="Set"
                onSubmit={v => setCustomDays($, v)}
              />
              <Text dimColor>Claude Code removes transcripts not changed within this period each time it starts.</Text>
            </Box>
          )}
          {statusUnder('auto')}
        </Box>

        <Box flexDirection="column" marginTop={1}>
          <Button key={stop('refresh')} plain hotkey="r" label="Refresh" {...start('refresh')} onPress={() => rescan($, 'refresh')} />
          <Button key={DELETE_KEY} plain hotkey="d" label="Delete the highlighted item (at once)" onPress={() => pressDelete($)} />
          <Button
            key={COPY_KEY}
            plain
            hotkey="c"
            label="Copy the highlighted session's resume command"
            onPress={pressed => pressCopy($, pressed.surface)}
          />
          {statusUnder('refresh')}
          {/* Drawn while its confirm shows too, so the highlight has somewhere to rest as the confirm goes. */}
          <Button
            key={stop('purge')}
            plain
            hotkey="x"
            label={
              old.length > 0
                ? `Clean up now: delete ${old.length} older than ${days} days (${size(oldBytes)})…`
                : `Clean up now: nothing older than ${days} days`
            }
            onPress={() => pressPurge($, old, days)}
          />
          {pending?.kind === 'purge' ? (
            <Box flexDirection="column" borderStyle="round" paddingX={1}>
              <Text color="yellow">
                {`Are you sure? Press x again to permanently delete ${plural(pending.keys.length, 'transcript')} older than ${days} days (${size(oldBytes)}). Esc cancels.${oldInSidebar > 0 ? ` This also removes ${plural(oldInSidebar, 'desktop sidebar entry', 'desktop sidebar entries')}.` : ''}`}
              </Text>
              <Button key={stop('purge-no')} label="Cancel" onPress={() => cancel($)} />
            </Box>
          ) : (
            statusUnder('purge')
          )}
        </Box>

        {scan?.desktopRunning === true && (
          <Text dimColor>
            The desktop app is running: sessions it has open show as running and can't be deleted until closed there.
          </Text>
        )}

        {GROUPS.map(g => {
          const list = byGroup.get(g.id) ?? []
          if (g.id === 'other' && list.length === 0 && status?.at !== `grp-${g.id}`) return false
          const isOpen = !collapsed.includes(g.id)
          const bytes = list.reduce((n, r) => n + r.bytes, 0)
          const clearable = list.filter(isDeletable)
          const clearBytes = clearable.reduce((n, r) => n + r.bytes, 0)
          const kept = list.length - clearable.length
          const archivedCount = list.filter(r => r.isArchived).length
          const leaveSidebar = clearable.filter(r => r.inSidebar && r.kind !== 'cowork').length
          const isAsking = pending?.kind === 'group' && pending.group === g.id
          return (
            <Box key={`g-${g.id}`} flexDirection="column" marginTop={1}>
              <Button
                key={stop(`grp-${g.id}`)}
                plain
                onPress={() => update($, collapsedAtom, c => (c.includes(g.id) ? c.filter(x => x !== g.id) : [...c, g.id]))}
              >
                <Text color={PURPLE} bold>{`${isOpen ? '▾' : '▸'} ${g.label}`}</Text>
                <Text dimColor>{`  ${list.length} · ${size(bytes)}`}</Text>
                {archivedCount > 0 && <Text color={AMBER}>{` · ${archivedCount} archived`}</Text>}
              </Button>
              {isAsking ? (
                <Box flexDirection="column" borderStyle="round" paddingX={1}>
                  <Text>
                    {`Delete all ${plural(pending.keys.length, `${g.noun} session`)} (${size(clearBytes)})?${kept > 0 ? ` ${kept} running or app-managed ${kept === 1 ? 'one is' : 'ones are'} kept.` : ''}${leaveSidebar > 0 ? ` ${leaveSidebar} also leave the desktop sidebar.` : ''} This cannot be undone. Press d again or choose Delete to confirm.`}
                  </Text>
                  <Button key={stop(`no-group-${g.id}`)} label="Cancel" onPress={() => cancel($)} />
                  <Button
                    key={stop(`yes-group-${g.id}`)}
                    variant="primary"
                    label={`Delete ${pending.keys.length}`}
                    onPress={() => confirm($)}
                  />
                </Box>
              ) : (
                isOpen &&
                clearable.length > 0 && (
                  <Button
                    key={stop(`clear-${g.id}`)}
                    plain
                    label={`  Delete all ${clearable.length} (${size(clearBytes)})…`}
                    onPress={() =>
                      ask($, { kind: 'group', group: g.id, keys: clearable.map(r => r.key) }, `no-group-${g.id}`)
                    }
                  />
                )
              )}
              {statusUnder(`grp-${g.id}`, 2)}
              {isOpen && list.length === 0 && <Text dimColor>  none</Text>}
              {isOpen && list.map(row)}
            </Box>
          )
        })}
      </Box>
    )
    order = drawn
    return tree
  })
}
