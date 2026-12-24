import { expect, test } from 'vitest'
import { harnesses } from '../src/main/harnesses/index'
import { createLimits } from '../src/main/usage/limits'
import { exec, runRpc, which } from '../src/main/platform/proc'

/**
 * Live limit discovery against every signed-in harness. Reads only: `/usage`, the account rate-limit
 * read, the model catalogs. No model turn is started and no Baton session is created or touched.
 *
 * Run with `npm run e2e` on a machine where at least one harness is signed in. Harnesses that are not
 * installed or not signed in are skipped, so this is safe to run without credentials.
 */
test('live limits: each signed-in harness reports through the normalized contract, or says why not', async (ctx) => {
  const signedIn: typeof harnesses = []
  for (const harness of harnesses) {
    const bin = which(harness.bin)
    if (!bin) {
      console.log(`${harness.id}: skipped (CLI not installed)`)
      continue
    }
    const probe = await harness.probe((args) => exec(bin, args))
    if (!probe.loggedIn) {
      console.log(`${harness.id}: skipped (not signed in: ${probe.detail})`)
      continue
    }
    signedIn.push(harness)
  }
  if (signedIn.length === 0) {
    console.log('no harness is installed and signed in: skipping the live limit smoke test')
    ctx.skip()
    return
  }

  const limits = createLimits({
    harnesses: signedIn,
    resolveBin: (id) => which(signedIn.find((h) => h.id === id)!.bin),
    exec,
    runRpc
  })
  const snapshot = await limits.refreshAll()

  for (const row of snapshot.harnesses) {
    console.log(JSON.stringify({
      harness: row.harnessId,
      status: row.status,
      error: row.error,
      records: row.records.length,
      kinds: [...new Set(row.records.map((r) => r.kind))],
      unavailable: row.unavailable.map((u) => `${u.kind}:${u.reason}`)
    }))
  }

  expect(snapshot.harnesses.map((h) => h.harnessId)).toEqual(signedIn.map((h) => h.id))
  for (const row of snapshot.harnesses) {
    // A harness is either usable, or it explains itself. Never "available" with nothing to show.
    const explained = row.status !== 'available' ? row.error !== null : row.records.length > 0
    expect(explained, `${row.harnessId} reported neither data nor a reason`).toBe(true)
    // Every reported value is already normalized: percent quotas never claim an absolute allowance.
    for (const record of row.records) {
      if (record.kind === 'quota' && record.unit === 'percent') expect(record.limit).toBe(100)
      if (record.kind === 'context_window') expect(record.usedTokens).toBeNull()
    }
  }

  // A harness with a working source reports at least one kind; the others must be named, not implied.
  const claude = snapshot.harnesses.find((h) => h.harnessId === 'claude')
  if (claude?.status === 'available') {
    expect(claude.records.some((r) => r.kind === 'quota' && r.unit === 'percent')).toBe(true)
    expect(claude.unavailable.map((u) => u.kind)).toEqual(expect.arrayContaining(['context_window', 'api_rate', 'spend']))
  }
}, 180_000)
