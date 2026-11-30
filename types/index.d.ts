export type TxGroup = 'desktop' | 'cli' | 'vscode' | 'cowork' | 'other'

/** code: a Code transcript; leftover: a session folder whose transcript is gone;
 * sidebar-only: a desktop sidebar entry whose transcript is gone; cowork: a Cowork local session. */
export type TxKind = 'code' | 'leftover' | 'sidebar-only' | 'cowork'

/** A desktop app record: `local_<uuid>.json`. */
export type TxRecord = { json: string; uuid: string }

export type TxRow = {
  key: string
  group: TxGroup
  kind: TxKind
  title: string
  ids: string[]
  cwd: string
  bytes: number
  mtimeMs: number
  createdMs: number
  isLive: boolean
  inSidebar: boolean
  isArchived: boolean
  isProtected: boolean
  paths: string[]
  records: TxRecord[]
}

export type TxScan = {
  scannedAt: number
  desktopRunning: boolean
  rows: TxRow[]
  errors: string[]
}

/** cleanupPeriodDays: what Claude Code runs under, and what ~/.claude/settings.json holds. */
export type TxCleanup = { effective: number | null; user: number | null }

/** A delete waiting for its confirm: one row, everything past the period, or a whole group. */
export type TxPending =
  | { kind: 'row'; key: string }
  | { kind: 'purge'; keys: string[] }
  | { kind: 'group'; group: TxGroup; keys: string[] }
  | null

/** busy: yellow, stays; ok: green, clears itself; warn: amber, clears itself; error: red, stays. */
export type TxTone = 'busy' | 'ok' | 'warn' | 'error'

/** A one-line status drawn under the pane element whose key is `at` (`row-…`, `grp-…`, `purge`, `refresh`, `auto`; `top` is under the help line). */
export type TxFlash = { id: number; at: string; text: string; tone: TxTone } | null

declare module 'claude-code' {
  interface PluginState {
    transcripts: {
      scan: Shaped<TxScan | null>
      cleanup: Shaped<TxCleanup | null>
      collapsed: Shaped<string[]>
      selected: Shaped<string | null>
      pending: Shaped<TxPending>
      /** The key of the pane element the highlight is on, for the `d` key. */
      focused: Shaped<string | null>
      /** The status line, under the element the person acted on. */
      flash: Shaped<TxFlash>
      /** Sessions whose delete is running: hidden from the list until it finishes. */
      deleting: Shaped<string[]>
    }
  }
}
