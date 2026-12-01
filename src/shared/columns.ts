import type { Column } from './types'

/** The ⚡ column verify cards wait in: one named Verify… or Ad-hoc. */
export const isVerifyColumn = (c: Pick<Column, 'name' | 'trigger'>) => Boolean(c.trigger) && /verif|ad-?hoc/i.test(c.name)

/** The default Ad-hoc column's prompt: the card itself is the instruction. */
export const ADHOC_PROMPT = '{{task.title}}\n\n{{task.description}}'
