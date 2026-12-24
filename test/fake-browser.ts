import { vi } from 'vitest'
import type { SessionBrowser } from '../src/main/execution/session-browser'
import type { BrowserBinding } from '../src/shared/execution/browserTools'
import { fake } from './fake-harness'

export const browserHarness = { ...fake, browser: { full: true, read: true } }

export function fakeBrowser(enabled = () => true) {
  let sequence = 0
  const tokens = new Map<string, BrowserBinding>()
  const browser = {
    host: {
      assignTab: vi.fn((_taskId: number, _sessionKey: string) => 1),
      releaseSession: vi.fn((_sessionKey: string) => {})
    },
    mcp: {
      issueToken: vi.fn((binding: BrowserBinding) => {
        const token = `test-browser-token-${++sequence}`
        tokens.set(token, binding)
        return token
      }),
      revokeToken: vi.fn((token: string) => { tokens.delete(token) })
    },
    url: 'http://127.0.0.1:12345/mcp',
    enabled
  } satisfies SessionBrowser
  return { browser, tokens }
}
