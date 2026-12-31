import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApi } from '../app/api'
import { createDb } from '../app/db'
import { createLimits } from '../usage/limits'
import { runRpc } from '../platform/proc'
import { harnesses, registerAdded, renameAdded, unregisterAdded } from './index'
import { claude, claudeAccount, generateClaudeHarnessId } from './claude'
import { codex } from './codex'
import { antigravity } from './antigravity'
import { pi } from './pi'
import { opencode } from './opencode'

describe('added Claude Code harnesses', () => {
  it('generateClaudeHarnessId produces stable claude-<8 hex> ids matching billing key format', () => {
    const id = generateClaudeHarnessId()
    expect(id).toMatch(/^claude-[0-9a-f]{8}$/)
    expect(`harness-${id}`).toMatch(/^[a-z0-9][a-z0-9_-]{0,63}$/)
  })

  it('db stores, lists, renames, and removes added_harnesses', () => {
    const db = createDb(':memory:')
    expect(db.listAddedHarnesses()).toEqual([])

    db.addAddedHarness({ id: 'claude-1a2b3c4d', type: 'claude', name: 'Work', created_at: 100 })
    db.addAddedHarness({ id: 'claude-5e6f7a8b', type: 'claude', name: 'Personal', created_at: 200 })
    expect(db.listAddedHarnesses()).toEqual([
      { id: 'claude-1a2b3c4d', type: 'claude', name: 'Work', created_at: 100 },
      { id: 'claude-5e6f7a8b', type: 'claude', name: 'Personal', created_at: 200 }
    ])

    db.renameAddedHarness('claude-1a2b3c4d', 'Company')
    expect(db.listAddedHarnesses()[0].name).toBe('Company')

    db.removeAddedHarness('claude-1a2b3c4d')
    expect(db.listAddedHarnesses()).toEqual([
      { id: 'claude-5e6f7a8b', type: 'claude', name: 'Personal', created_at: 200 }
    ])
  })

  it('keeps built-in harnesses unchanged when no added harnesses are registered', () => {
    expect(harnesses).toEqual([claude, codex, antigravity, pi, opencode])
    expect(claude.cliEnv).toBeUndefined()
    expect(claude.env).toEqual({ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' })
  })

  it('claudeAccount sets CLAUDE_CONFIG_DIR in env and cliEnv and preserves sessionArgs', () => {
    const configDir = '/tmp/baton-test/harnesses/claude-1a2b3c4d'
    const acc = claudeAccount({ id: 'claude-1a2b3c4d', name: 'Work', configDir })

    expect(acc.id).toBe('claude-1a2b3c4d')
    expect(acc.name).toBe('Work')
    expect(acc.env).toEqual({ ...claude.env, CLAUDE_CONFIG_DIR: configDir })
    expect(acc.cliEnv).toEqual({ CLAUDE_CONFIG_DIR: configDir })
    expect(acc.sessionArgs({ model: 'sonnet', permission: 'read' })).toEqual(
      claude.sessionArgs({ model: 'sonnet', permission: 'read' })
    )
  })

  it('added harness probe names orgName from auth status, falls back to authMethod, and reports Not signed in', async () => {
    const acc = claudeAccount({ id: 'claude-1a2b3c4d', name: 'Work', configDir: '/tmp/work' })
    const fixtureJson = JSON.parse(readFileSync(join(process.cwd(), 'test/fixtures/limits/claude-auth.json'), 'utf8'))
    fixtureJson.orgName = 'Acme Inc'

    const withOrg = await acc.probe(async (args) => {
      if (args[0] === '--version') return { code: 0, stdout: '2.1.0\n', stderr: '' }
      return { code: 0, stdout: JSON.stringify(fixtureJson), stderr: '' }
    })
    expect(withOrg.loggedIn).toBe(true)
    expect(withOrg.detail).toBe('Signed in to Acme Inc')

    const withoutOrg = await acc.probe(async (args) => {
      if (args[0] === '--version') return { code: 0, stdout: '2.1.0\n', stderr: '' }
      return { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }), stderr: '' }
    })
    expect(withoutOrg.loggedIn).toBe(true)
    expect(withoutOrg.detail).toBe('Signed in (claude.ai)')

    const signedOut = await acc.probe(async () => ({ code: 1, stdout: '', stderr: '' }))
    expect(signedOut.loggedIn).toBe(false)
    expect(signedOut.detail).toBe('Not signed in')
  })

  it('registry helpers mutate harnesses in place after built-ins', () => {
    const acc = claudeAccount({ id: 'claude-1a2b3c4d', name: 'Work', configDir: '/tmp/work' })
    registerAdded(acc)
    try {
      expect(harnesses.slice(0, 5)).toEqual([claude, codex, antigravity, pi, opencode])
      expect(harnesses[5]).toBe(acc)

      expect(renameAdded('claude-1a2b3c4d', 'Company')).toBe(true)
      expect(harnesses[5].name).toBe('Company')

      expect(unregisterAdded('claude-1a2b3c4d')).toBe(true)
      expect(harnesses).toEqual([claude, codex, antigravity, pi, opencode])
    } finally {
      unregisterAdded('claude-1a2b3c4d')
    }
  })

  it('limits creates state lazily for added harnesses registered after createLimits and passes cliEnv', async () => {
    const list = [claude]
    const execCalls: Array<{ bin: string; args: string[]; env?: Record<string, string> }> = []
    const limits = createLimits({
      harnesses: list,
      resolveBin: () => '/usr/local/bin/claude',
      exec: async (bin, args, opts) => {
        execCalls.push({ bin, args, env: opts?.env })
        if (args[0] === 'auth') {
          return { code: 0, stdout: JSON.stringify({ loggedIn: true, orgId: opts?.env?.CLAUDE_CONFIG_DIR ? 'org-work' : 'org-home' }), stderr: '' }
        }
        return { code: 0, stdout: JSON.stringify({ result: 'Current session: 10% used · resets 5pm (UTC)' }), stderr: '' }
      }
    })

    const acc = claudeAccount({ id: 'claude-1a2b3c4d', name: 'Work', configDir: '/tmp/work' })
    list.push(acc)

    const beforeRefresh = limits.snapshot()
    expect(beforeRefresh.harnesses.map((h) => h.harnessId)).toEqual(['claude', 'claude-1a2b3c4d'])

    const afterRefresh = await limits.refreshAll()
    expect(afterRefresh.harnesses.map((h) => h.harnessId)).toEqual(['claude', 'claude-1a2b3c4d'])

    const claudeCalls = execCalls.filter((c) => !c.env)
    const workCalls = execCalls.filter((c) => c.env?.CLAUDE_CONFIG_DIR === '/tmp/work')
    expect(claudeCalls.length).toBeGreaterThan(0)
    expect(workCalls.length).toBeGreaterThan(0)
  })

  it('registerAdded creates configDir and api listHarnesses/loginHarness plumb cliEnv and invalidate cache', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'baton-added-claude-'))
    const configDir = join(tmp, 'harnesses', 'claude-1a2b3c4d')
    const execCalls: Array<{ bin: string; args: string[]; env?: Record<string, string> }> = []
    const terminalCalls: string[][] = []

    const db = createDb(':memory:')
    const api = createApi({
      db,
      harnesses,
      resolveBin: (id) => (id === 'claude' || id.startsWith('claude-') ? '/usr/local/bin/claude' : null),
      exec: async (bin, args, opts) => {
        execCalls.push({ bin, args, env: opts?.env })
        if (args[0] === '--version') return { code: 0, stdout: '2.1.0\n', stderr: '' }
        return { code: 0, stdout: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', orgName: 'Acme Inc' }), stderr: '' }
      },
      openTerminal: async (argv) => { terminalCalls.push(argv) },
      runner: {} as never,
      verifier: {} as never,
      limits: {} as never,
      pricing: {} as never,
      billing: {} as never,
      breakdowns: {} as never,
      finisher: {} as never,
      prs: {} as never,
      reviewGuides: {} as never,
      git: {} as never,
      attachments: {} as never,
      verification: async () => ({}) as never,
      pickAttachments: async () => [],
      pickDirectory: async () => null,
      openPath: async () => {},
      openExternal: async () => {}
    })

    try {
      const initial = await api.listHarnesses()
      expect(initial.map((h) => h.id)).toEqual(['claude', 'codex', 'antigravity', 'pi', 'opencode'])
      expect(execCalls.every((c) => c.env === undefined)).toBe(true)

      await api.loginHarness('claude')
      expect(terminalCalls[0]).toEqual(['/usr/local/bin/claude', 'auth', 'login'])

      const acc = claudeAccount({ id: 'claude-1a2b3c4d', name: 'Work', configDir })
      registerAdded(acc)
      expect(existsSync(configDir)).toBe(true)

      execCalls.length = 0
      const afterRegister = await api.listHarnesses()
      expect(afterRegister.map((h) => h.id)).toEqual(['claude', 'codex', 'antigravity', 'pi', 'opencode', 'claude-1a2b3c4d'])
      expect(afterRegister[5].authDetail).toBe('Signed in to Acme Inc')
      expect(execCalls.some((c) => c.env?.CLAUDE_CONFIG_DIR === configDir)).toBe(true)

      await api.loginHarness('claude-1a2b3c4d')
      expect(terminalCalls[1]).toEqual(['/usr/bin/env', `CLAUDE_CONFIG_DIR=${configDir}`, '/usr/local/bin/claude', 'auth', 'login'])

      renameAdded('claude-1a2b3c4d', 'Company')
      const afterRename = await api.listHarnesses()
      expect(afterRename[5].name).toBe('Company')

      unregisterAdded('claude-1a2b3c4d')
      const afterUnregister = await api.listHarnesses()
      expect(afterUnregister.map((h) => h.id)).toEqual(['claude', 'codex', 'antigravity', 'pi', 'opencode'])
    } finally {
      unregisterAdded('claude-1a2b3c4d')
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('runRpc forwards opts.env to the spawned process', async () => {
    const res = await runRpc(
      process.execPath,
      ['-e', 'process.stdout.write(process.env.BATON_TEST_VAR || "")'],
      [],
      { env: { ...process.env as Record<string, string>, BATON_TEST_VAR: 'hello-rpc' } }
    )
    expect(res.code).toBe(0)
    expect(res.stdout).toBe('hello-rpc')
  })
})
