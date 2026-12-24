import type { Connection } from '../platform/db/connection'

export interface AddedHarnessRow {
  id: string
  type: string
  name: string
  created_at: number
}

export function createHarnessRepository({ all, run }: Connection) {
  return {
    listAddedHarnesses(): AddedHarnessRow[] {
      return all<AddedHarnessRow>('SELECT id, type, name, created_at FROM added_harnesses ORDER BY created_at ASC, rowid ASC')
    },

    addAddedHarness(row: AddedHarnessRow): void {
      run('INSERT INTO added_harnesses (id, type, name, created_at) VALUES (?, ?, ?, ?)',
        row.id,
        row.type,
        row.name,
        row.created_at
      )
    },

    renameAddedHarness(id: string, name: string): void {
      run('UPDATE added_harnesses SET name = ? WHERE id = ?', name, id)
    },

    removeAddedHarness(id: string): void {
      run('DELETE FROM added_harnesses WHERE id = ?', id)
    },

    findBoardsUsingHarness(harnessId: string): string[] {
      const names = new Set<string>()
      const taskRows = all('SELECT DISTINCT b.name FROM tasks t JOIN boards b ON b.id = t.board_id WHERE t.harness = ?', harnessId) as Array<{ name: string }>
      for (const row of taskRows) names.add(row.name)

      const colRows = all('SELECT b.name, c.trigger_json FROM columns c JOIN boards b ON b.id = c.board_id WHERE c.trigger_json IS NOT NULL') as Array<{ name: string; trigger_json: string }>
      for (const row of colRows) {
        if (names.has(row.name)) continue
        try {
          const t = JSON.parse(row.trigger_json) as { harness?: unknown; runners?: Array<{ harness?: unknown }> } | null
          if (!t) continue
          if (t.harness === harnessId || (Array.isArray(t.runners) && t.runners.some((r) => r?.harness === harnessId))) {
            names.add(row.name)
          }
        } catch {
          // ignore malformed trigger_json
        }
      }
      return Array.from(names).sort((a, b) => a.localeCompare(b))
    }
  }
}
