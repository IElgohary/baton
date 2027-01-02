import type { LimitReport } from '../../shared/usage/limits'
import type { HarnessUsageEvent } from './usage'
import type { ExecResult } from '../platform/proc'
import { existsSync, readFileSync, statSync } from 'node:fs'
import type { Attachment } from '../../shared/attachments/types'
import type { Permission } from '../../shared/harnesses/types'
import type { SessionEvent } from '../../shared/execution/types'

export const INLINE_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp'])
export const MAX_INLINE_IMAGE_BYTES = 3_700_000
export const MAX_INLINE_PDF_BYTES = 10_000_000

/** Detect PNG, JPEG, GIF, WEBP, or PDF from actual file header bytes (never trusts extensions). */
export function detectMagicMime(buf: Buffer): string | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return 'image/png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 6 && (buf.subarray(0, 6).toString('ascii') === 'GIF87a' || buf.subarray(0, 6).toString('ascii') === 'GIF89a')) return 'image/gif'
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp'
  if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') return 'application/pdf'
  return null
}

export interface HarnessAttachment {
  id: number
  name: string
  mimeType: string
  size: number
  path: string
  attachment?: Attachment
}

/**
 * Read an attachment as base64 only if it exists, stays within `maxBytes`, and its magic bytes match
 * one of `allowedMimes`. Misnamed or corrupt files return null so callers fall back to path-only listing.
 */
export function readInlineMedia(
  filePath: string,
  allowedMimes: ReadonlySet<string>,
  maxBytes: number
): { mediaType: string; data: string } | null {
  if (!existsSync(filePath)) return null
  const st = statSync(filePath)
  if (!st.isFile() || st.size === 0 || st.size > maxBytes) return null
  const buf = readFileSync(filePath)
  const mediaType = detectMagicMime(buf)
  if (!mediaType || !allowedMimes.has(mediaType)) return null
  return { mediaType, data: buf.toString('base64') }
}

/** Runs the harness binary with `args` (no shell). */
export type RunBin = (args: string[]) => Promise<ExecResult>

/**
 * Runs a JSONL request/response harness (one long-lived process) for a bounded, isolated probe: each line
 * is written after the previous request's response arrives, then stdin is closed and the process is
 * stopped. Returns every stdout line. Used by limit probes that must not touch a Baton session.
 */
export type RunRpc = (args: string[], lines: string[], opts?: { timeoutMs?: number }) => Promise<ExecResult>

/** Runs the CLI as a local server while `use` runs, and passes it the first line the server prints. */
export type RunServer = <T>(args: string[], env: Record<string, string>, use: (firstLine: string) => Promise<T>) => Promise<T>

export interface Probe {
  version: string | null
  loggedIn: boolean
  /** Human-readable auth status or error. */
  detail: string
  models: string[]
  /** Effort levels the installed CLI reports, lowest to highest. Absent: the adapter's static `efforts` apply. */
  efforts?: string[]
  /**
   * Effort levels per model, keyed by the ids in `models`. An empty array means the model has no effort setting.
   * Absent for a model: the CLI does not say, so the harness-wide `efforts` apply.
   */
  modelEfforts?: Record<string, string[]>
}

/**
 * What a harness parser emits: transcript events, usage observations, plus the harness's own session id
 * (used to resume the session later). Usage is deliberately not a `SessionEvent`: it is accounting data,
 * not something the user reads in the transcript.
 */
export type ParsedEvent =
  | SessionEvent
  | { kind: 'session'; id: string }
  /** A normalized usage observation (tokens, charge, model, semantics) reported by the harness. */
  | { kind: 'usage'; usage: HarnessUsageEvent }
  /** A line to write back to the CLI's stdin, e.g. answering a dialog the CLI is blocked on. */
  | { kind: 'reply'; line: string }
  | { kind: 'approval'; id: string | number; message: string; detail?: string; reply: (action: 'accept' | 'decline' | 'cancel') => string }
  | { kind: 'approval_resolved'; id: string | number }

export interface SessionOpts {
  model: string
  permission: Permission
  resume?: string
  /** Absolute path the session process runs in, for protocols that also need it in a message. */
  cwd?: string
  addDirs?: string[]
  /** The chosen effort level, passed to the CLI as-is. Empty or absent: the harness default, nothing is sent. */
  effort?: string
  /** Sampling temperature. Absent: the harness default, nothing is sent. 0 is a real value. */
  temperature?: number
  /**
   * MCP endpoint for this process. The token is only in the child environment (BATON_BROWSER_TOKEN) and must
   * never go into process arguments (visible in ps). `scratchDir` is a private 0700 directory, removed when the
   * session ends, for a harness that must write the token to a 0600 file.
   */
  browser?: { url: string; scratchDir: string }
}

/** One per session process. */
export interface SessionParser {
  /** stdout line → events. Must emit `turn_end` when a turn finishes. */
  line(line: string): ParsedEvent[]
  /** Stdin lines sent once when the process starts, before the first turn (e.g. asking for its session id). */
  startup?: string[]
  /** Stdin lines that send one user turn, for protocols where that needs session state; else `encodeTurn`. */
  turn?(text: string, attachments?: HarnessAttachment[]): string[]
}

/**
 * A local coding-agent CLI driven as a long-lived session: the app starts one process,
 * writes user turns to its stdin, and reads a JSON event stream from stdout.
 *
 * To add one: implement this in `harnesses/<id>.ts` and append it to `harnesses/index.ts`.
 */
export interface Harness {
  id: string
  name: string
  /** Default executable name, looked up on PATH unless overridden in Settings. */
  bin: string
  /** Extra environment variables for session processes, for CLIs that take per-session config that way. */
  env?: Record<string, string> | ((o: SessionOpts) => Record<string, string>)
  /** Browser support by permission. Omit this capability to disable browser access. */
  browser?: { full: boolean; read: boolean }
  /** Environment variables for every CLI call (probe, limits, sign-in), not only sessions. */
  cliEnv?: Record<string, string>
  /** Args for the interactive sign-in, opened in a new terminal window. */
  loginArgs: string[]
  /**
   * Reports version, sign-in and models. `rpc` runs a short-lived request/response process for catalogs that
   * are only available over RPC (e.g. per-model effort levels); it is optional, and a probe must still answer
   * without it. The same goes for `serve`, for catalogs only available from the CLI's HTTP server.
   */
  probe(run: RunBin, rpc?: RunRpc, serve?: RunServer): Promise<Probe>
  /**
   * Optional limit/quota capability. Returns normalized readings (and explicitly unavailable kinds) only;
   * the refresh service owns availability, `checkedAt` and stale state. Harnesses without a reliable limit
   * source omit this. `rpc` is for protocols that need a short-lived request/response process.
   */
  limits?(run: RunBin, rpc: RunRpc): Promise<LimitReport>
  /**
   * Args that start a session process. `model` may be '' (harness default); `resume` continues an earlier session.
   * `env` is the child's environment: a harness that needs the browser token reads BATON_BROWSER_TOKEN from it.
   * Such a harness may write files only under `o.browser.scratchDir`, which the session removes when it ends.
   */
  sessionArgs(o: SessionOpts, env?: Readonly<Record<string, string | undefined>>): string[]
  /** The stdin line that sends one user turn, optionally with attached photos/documents (unless the parser has `turn`). */
  encodeTurn?(text: string, attachments?: HarnessAttachment[]): string
  /** Harness-specific permission notice prepended to the first turn; empty when permission is full. With `browser`, the note for a session that has browser access (session-browser.ts appends only what differs). */
  promptNote?(permission: Permission, browser?: SessionOpts['browser']): string
  /**
   * Effort levels the harness accepts, lowest to highest, as passed in `SessionOpts.effort`. Absent: the
   * harness has no effort setting. Per-model narrowing comes from `probe`.
   */
  efforts?: string[]
  /** The model's own effort levels, for a CLI that fails on any other. Absent or undefined: not known, so all are sent. */
  effortsOf?(model: string): string[] | undefined
  /** Short, user-facing reason when the harness has no effort setting (shown in place of the dropdown). */
  effortNote?: string
  /** Sampling temperature range the harness accepts. Absent: the harness has no temperature setting. */
  temperature?: { min: number; max: number }
  /** Whether a temperature can be sent for this model ('': none chosen). Absent: it can for every model. */
  acceptsTemperature?(model: string): boolean
  parser(o: SessionOpts): SessionParser
}

/**
 * The effort to send and record for a session: the chosen level when the harness has effort levels
 * and the model is not known to lack it, else ''.
 * Session code uses this so a run never claims an effort that was not sent.
 */
export function supportedEffort(harness: Pick<Harness, 'efforts' | 'effortsOf'>, model: string, effort: string | undefined): string {
  if (!harness.efforts?.length || !effort) return ''
  return harness.effortsOf?.(model)?.includes(effort) === false ? '' : effort
}

/**
 * The temperature to send and record for a session: the chosen value when the harness and model
 * accept it, else undefined.
 * 0 is a real value, so never test it for truthiness.
 */
export function supportedTemperature(harness: Pick<Harness, 'temperature' | 'acceptsTemperature'>, model: string, value: number | null | undefined): number | undefined {
  const range = harness.temperature
  if (!range || value == null || !Number.isFinite(value) || harness.acceptsTemperature?.(model) === false) return undefined
  return value >= range.min && value <= range.max ? value : undefined
}
