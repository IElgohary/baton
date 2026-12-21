import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Browsers } from './browser'
import type { createBrowserMcp } from './browser-mcp'
import { startSession, type SessionSpec } from './session'

export interface SessionBrowser {
  host: Pick<Browsers, 'assignTab' | 'releaseSession'>
  mcp: Pick<ReturnType<typeof createBrowserMcp>, 'issueToken' | 'revokeToken'>
  url: string | undefined
  enabled: () => boolean
}

const browserNote = "\n\nBaton's browser is available through the `baton_browser` MCP tools (`browser_*`). The user sees the same page in the card's Browser tab. To check UI work, start the dev server from your worktree, open `http://localhost:<port>`, take a snapshot or screenshot and confirm it renders and behaves before reporting [DONE]."

/** One browser binding per card session process, including each resume or retry. */
export function startCardSession(browser: SessionBrowser | undefined, taskId: number, spec: SessionSpec) {
  const { permission } = spec
  if (!browser?.url || !spec.harness.browser?.[permission] || !browser.enabled()) return startSession(spec)

  const sessionKey = randomUUID()
  let token: string | undefined
  let scratchDir: string | undefined
  const release = () => {
    try {
      if (token !== undefined) browser.mcp.revokeToken(token)
    } catch {
      console.error('Could not revoke a browser session token')
    }
    try {
      browser.host.releaseSession(sessionKey)
    } catch {
      console.error('Could not release a browser session tab')
    }
    // Harnesses that need the token in a file write it here; it goes with the session.
    try {
      if (scratchDir !== undefined) rmSync(scratchDir, { recursive: true, force: true })
    } catch {
      console.error('Could not remove a browser session scratch directory')
    }
  }

  try {
    browser.host.assignTab(taskId, sessionKey)
    token = browser.mcp.issueToken({ taskId, sessionKey, permission })
    scratchDir = mkdtempSync(join(tmpdir(), 'baton-browser-'))
    const note = permission === 'read'
      ? 'You can only observe: navigate, snapshot, screenshot, scroll, wait, read console/network errors.'
      : "If a page needs a login, ask the user with [QUESTION] to sign in in the card's Browser tab."
    const session = startSession({
      ...spec,
      browser: { url: browser.url, token, scratchDir },
      firstTurn: spec.firstTurn + browserNote + '\n' + note
    })
    return { ...session, result: session.result.finally(release) }
  } catch (error) {
    release()
    throw error
  }
}
