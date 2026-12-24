import { DatabaseSync, type StatementResultingChanges } from 'node:sqlite'

export type Row = Record<string, unknown>
export type Param = string | number | null

/** The SQLite handle the repositories share. Statements run synchronously; rows are plain objects. */
export interface Connection {
  all<T>(sql: string, ...p: Param[]): T[]
  get<T>(sql: string, ...p: Param[]): T | undefined
  run(sql: string, ...p: Param[]): StatementResultingChanges
  exec(sql: string): void
  /**
   * Runs `fn` in one transaction. A call made while a transaction is open joins it: it runs inside the outer one, its
   * errors propagate, and only the outermost call commits or rolls back. There are no savepoints.
   */
  tx<T>(fn: () => T): T
  close(): void
}

/** Opens (or creates) the SQLite file with the connection settings Baton uses. Migrations are applied separately. */
export function openConnection(file: string): Connection {
  const db = new DatabaseSync(file)
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;')
  let depth = 0
  const all = <T>(sql: string, ...p: Param[]) => db.prepare(sql).all(...p) as T[]
  const get = <T>(sql: string, ...p: Param[]) => db.prepare(sql).get(...p) as T | undefined
  const run = (sql: string, ...p: Param[]) => db.prepare(sql).run(...p)
  const exec = (sql: string) => db.exec(sql)
  const tx = <T>(fn: () => T): T => {
    if (depth > 0) return fn()
    db.exec('BEGIN')
    depth = 1
    try {
      const r = fn()
      db.exec('COMMIT')
      return r
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    } finally {
      depth = 0
    }
  }
  return { all, get, run, exec, tx, close: () => db.close() }
}
