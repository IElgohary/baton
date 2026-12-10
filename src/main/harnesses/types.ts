import type { LimitReport } from '../../shared/limits'
import type { Permission, SessionEvent } from '../../shared/types'
import type { HarnessUsageEvent } from './usage'

export interface ExecResult {
  code: number
  stdout: string
  stderr: string
}

/** Runs the harness binary with `args` (no shell). */
export type RunBin = (args: string[]) => Promise<ExecResult>

/**
 * Runs a JSONL request/response harness (one long-lived process) for a bounded, isolated probe: each line
 * is written after the previous request's response arrives, then stdin is closed and the process is
 * stopped. Returns every stdout line. Used by limit probes that must not touch a Baton session.
 */
export type RunRpc = (args: string[], lines: string[], opts?: { timeoutMs?: number }) => Promise<ExecResult>

export interface Probe {
  version: string | null
  loggedIn: boolean
  /** Human-readable auth status or error. */
  detail: string
  models: string[]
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

export interface SessionOpts { model: string; permission: Permission; resume?: string }

/** One parser per session process. */
export interface SessionParser {
  /** stdout line → events. Must emit `turn_end` when a turn finishes. */
  line(line: string): ParsedEvent[]
  /** Stdin lines sent once when the process starts, before the first turn (e.g. asking for its session id). */
  startup?: string[]
  /** Stdin lines that send one user turn, for protocols where that needs session state; else `encodeTurn`. */
  turn?(text: string): string[]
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
  /** Extra environment variables for session processes. */
  env?: Record<string, string>
  /** Args for the interactive sign-in, opened in a new terminal window. */
  loginArgs: string[]
  probe(run: RunBin): Promise<Probe>
  /**
   * Optional limit/quota capability. Returns normalized readings (and explicitly unavailable kinds) only;
   * the refresh service owns availability, `checkedAt` and stale state. Harnesses without a reliable limit
   * source omit this. `rpc` is for protocols that need a short-lived request/response process.
   */
  limits?(run: RunBin, rpc: RunRpc): Promise<LimitReport>
  /** Args that start a session process. `model` may be '' (harness default); `resume` continues an earlier session. */
  sessionArgs(o: SessionOpts): string[]
  /** The stdin line that sends one user turn (unless the parser has `turn`). */
  encodeTurn?(text: string): string
  /** Harness-specific guidance appended to the first turn, e.g. how its read-only mode behaves. */
  promptNote?(permission: Permission): string
  parser(o: SessionOpts): SessionParser
}
