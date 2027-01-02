import { execFile, spawn } from 'node:child_process'
import type { ChildProcess, SpawnOptions } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import { accessSync, constants } from 'node:fs'
import { delimiter, join } from 'node:path'

export interface ExecResult {
  code: number
  stdout: string
  stderr: string
}

export type Spawn = (bin: string, args: string[], opts: SpawnOptions) => ChildProcess

/** execFile that never throws: returns the exit code and output. */
export function exec(bin: string, args: string[], opts: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(bin, args, { cwd: opts.cwd, env: opts.env, timeout: opts.timeoutMs ?? 60_000, maxBuffer: 20 * 1024 * 1024 },
      (err, stdout, stderr) => {
        const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0
        resolve({ code, stdout: String(stdout), stderr: String(stderr || (err && !stdout ? err.message : '')) })
      })
  })
}

/** Stream a command while retaining only a bounded UTF-8 stdout prefix. */
export function execBounded(bin: string, args: string[], opts: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; maxChars: number }): Promise<ExecResult & { truncated: boolean }> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try { child = spawn(bin, args, { cwd: opts.cwd, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'] }) }
    catch (error) { resolve({ code: 1, stdout: '', stderr: String((error as Error).message ?? error), truncated: false }); return }
    let stdout = ''
    let stderr = ''
    let truncated = false
    let settled = false
    const decoder = new StringDecoder('utf8')
    const finish = (code: number, extra = '') => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ code, stdout, stderr: (stderr + extra).slice(0, 8_000), truncated })
    }
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish(1, `timed out after ${opts.timeoutMs ?? 60_000}ms`) }, opts.timeoutMs ?? 60_000)
    child.on('error', (error) => finish(1, error.message))
    child.stdout!.on('data', (chunk: Buffer) => {
      const text = decoder.write(chunk)
      const room = opts.maxChars + 1 - stdout.length
      if (room > 0) stdout += text.slice(0, room)
      if (stdout.length > opts.maxChars) { stdout = stdout.slice(0, opts.maxChars); truncated = true }
    })
    child.stderr!.on('data', (chunk: Buffer) => { if (stderr.length < 8_000) stderr += chunk.toString('utf8').slice(0, 8_000 - stderr.length) })
    child.on('close', (code) => {
      const tail = decoder.end()
      if (!truncated && tail) {
        stdout += tail.slice(0, opts.maxChars + 1 - stdout.length)
        if (stdout.length > opts.maxChars) { stdout = stdout.slice(0, opts.maxChars); truncated = true }
      }
      finish(code ?? 1)
    })
  })
}

/**
 * Run a JSONL request/response CLI (e.g. `codex app-server`, `pi --mode rpc`) for one bounded probe: write
 * each line once the previous request's response (`id`) has arrived, then close stdin and stop the process.
 * Never throws: a timeout or a missing binary comes back as a non-zero code with a short stderr, and the
 * process is always killed. Nothing is written to a Baton session; this is a separate process.
 */
export function runRpc(
  bin: string,
  args: string[],
  lines: string[],
  opts: { timeoutMs?: number; env?: Record<string, string> } = {}
): Promise<ExecResult> {
  const timeoutMs = opts.timeoutMs ?? 20_000
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], ...(opts.env ? { env: opts.env } : {}) })
    } catch (error) {
      resolve({ code: 1, stdout: '', stderr: String((error as Error).message ?? error) })
      return
    }

    let stdout = ''
    let stderr = ''
    let buffer = ''
    let index = 0
    let pending: string | null = null
    let closed = false
    let graceTimer: ReturnType<typeof setTimeout> | undefined

    const stop = (code: number, extra?: string) => {
      if (closed) return
      closed = true
      clearTimeout(timer)
      if (graceTimer) clearTimeout(graceTimer)
      if (extra) stderr += extra
      try { child.kill('SIGKILL') } catch { /* already gone */ }
      resolve({ code, stdout, stderr })
    }
    const timer = setTimeout(() => stop(1, `timed out after ${timeoutMs}ms`), timeoutMs)

    child.on('error', (error) => stop(1, String(error.message ?? error)))
    child.on('close', (code) => stop(code ?? 1))
    child.stderr!.on('data', (d) => { stderr += String(d) })

    const writeNext = () => {
      if (closed) return
      if (index >= lines.length) {
        // Everything answered: close stdin and give the CLI a moment to exit before the hard stop.
        try { child.stdin!.end() } catch { /* already closed */ }
        graceTimer = setTimeout(() => stop(0), 1_500)
        return
      }
      const line = lines[index++]
      let id: string | null = null
      try {
        const parsed = JSON.parse(line) as { id?: unknown }
        if (parsed && parsed.id !== null && parsed.id !== undefined) id = String(parsed.id)
      } catch { /* not JSON: send it and move on */ }
      try { child.stdin!.write(`${line}\n`) } catch { stop(1, 'could not write to the process'); return }
      if (id === null) setTimeout(writeNext, 0)
      else pending = id
    }

    child.stdout!.on('data', (chunk) => {
      const text = String(chunk)
      stdout += text
      buffer += text
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        const line = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (pending !== null) {
          try {
            const message = JSON.parse(line) as { id?: unknown }
            if (message && message.id !== null && message.id !== undefined && String(message.id) === pending) {
              pending = null
              writeNext()
            }
          } catch { /* notification or non-JSON output */ }
        }
        newline = buffer.indexOf('\n')
      }
    })

    writeNext()
  })
}

/**
 * Run a local server for the duration of `use`, which gets the first line the server prints (its address). The
 * server is always stopped. Rejects when it prints nothing, exits early, or `use` fails or outlasts the timeout.
 */
export async function withServer<T>(
  bin: string,
  args: string[],
  use: (firstLine: string) => Promise<T>,
  opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}
): Promise<T> {
  const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'ignore'], env: opts.env })
  let timer: ReturnType<typeof setTimeout> | undefined
  const gone = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('the server timed out')), opts.timeoutMs ?? 15_000)
    child.on('error', reject)
    child.on('close', () => reject(new Error('the server exited')))
  })
  const firstLine = new Promise<string>((resolve) => {
    let out = ''
    child.stdout.on('data', (chunk) => {
      out += String(chunk)
      if (out.includes('\n')) resolve(out.slice(0, out.indexOf('\n')))
    })
  })
  try {
    return await Promise.race([firstLine.then(use), gone])
  } finally {
    clearTimeout(timer)
    child.kill('SIGKILL')
  }
}

/**
 * GUI-launched apps (Finder, a Linux desktop launcher) get a minimal PATH. Copy the login shell's PATH so
 * CLIs installed via Homebrew / npm / ~/.local/bin are found.
 */
export async function adoptLoginShellPath(): Promise<void> {
  if (process.platform === 'win32') return // Windows apps inherit the user's PATH
  const shell = process.env.SHELL || (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash')
  // `env` prints the exported, colon-joined PATH in bash, zsh and fish alike (fish's "$PATH" would be space-joined).
  const r = await exec(shell, ['-ilc', 'env'], { timeoutMs: 10_000 })
  const path = r.stdout.split('\n').filter((l) => l.startsWith('PATH=')).pop()?.slice(5)
  if (path) process.env.PATH = path
}

/** Absolute path of `name` on PATH, or null. Absolute paths are checked as-is. */
export function which(name: string): string | null {
  const candidates = name.includes('/') ? [name] : (process.env.PATH ?? '').split(delimiter).map((d) => join(d, name))
  for (const c of candidates) {
    try { accessSync(c, constants.X_OK); return c } catch { /* next */ }
  }
  return null
}
