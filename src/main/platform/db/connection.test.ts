import { expect, test } from 'vitest'
import { openConnection } from './connection'

const rows = (conn: ReturnType<typeof openConnection>) => conn.all<{ v: number }>('SELECT v FROM t ORDER BY v').map((r) => r.v)
const withTable = () => {
  const conn = openConnection(':memory:')
  conn.exec('CREATE TABLE t (v INTEGER)')
  return conn
}

test('a nested tx joins the outer transaction and commits with it', () => {
  const conn = withTable()
  conn.tx(() => {
    conn.run('INSERT INTO t (v) VALUES (1)')
    conn.tx(() => conn.run('INSERT INTO t (v) VALUES (2)'))
  })
  expect(rows(conn)).toEqual([1, 2])
  conn.close()
})

test('an inner tx error reaches the caller and rolls back the outer writes', () => {
  const conn = withTable()
  expect(() => conn.tx(() => {
    conn.run('INSERT INTO t (v) VALUES (1)')
    conn.tx(() => { throw new Error('inner failed') })
  })).toThrow('inner failed')
  expect(rows(conn)).toEqual([])
  conn.close()
})

test('an outer error after a successful inner tx rolls back both', () => {
  const conn = withTable()
  expect(() => conn.tx(() => {
    conn.tx(() => conn.run('INSERT INTO t (v) VALUES (1)'))
    throw new Error('outer failed')
  })).toThrow('outer failed')
  expect(rows(conn)).toEqual([])
  conn.close()
})

test('tx works again after a failure', () => {
  const conn = withTable()
  expect(() => conn.tx(() => { conn.tx(() => { throw new Error('first') }) })).toThrow('first')
  expect(() => conn.tx(() => { throw new Error('second') })).toThrow('second')
  conn.tx(() => conn.run('INSERT INTO t (v) VALUES (3)'))
  expect(rows(conn)).toEqual([3])
  conn.close()
})
