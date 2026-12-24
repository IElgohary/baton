import { cleanAssistantText } from '../../shared/search/text'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import type { EpicSearchResult, TaskSearchResult } from '../../shared/search/types'
import { createDb } from '../app/db'
import { PR_RULES_REMINDER } from '../../shared/review/comment-drafts'
import { MARK_END, MARK_START, buildRunSearchText, cleanUserEventText, highlightTerms } from '../../shared/search/text'
import { CONTINUE_PROMPT, protocol } from '../../shared/execution/protocol'

const stripMarks = (s: string | null | undefined) => (s ?? '').replace(/[\u0001\u0002]/g, '')

describe('conversation extraction & highlighting helpers', () => {
  it('keeps inconclusive evidence searchable without indexing its protocol marker', () => {
    expect(cleanAssistantText('[INCONCLUSIVE] missing staging logs, so behavior cannot be verified.'))
      .toBe('missing staging logs, so behavior cannot be verified.')
    expect(cleanAssistantText('The docs mention [INCONCLUSIVE] as a marker.\n[DONE]')).toBe('The docs mention [INCONCLUSIVE] as a marker.')
  })
  it('extracts human user prompts while dropping template boilerplate and CONTINUE_PROMPT', () => {
    const rules = protocol({ questions: true })
    expect(cleanUserEventText(CONTINUE_PROMPT)).toBe('')
    expect(cleanUserEventText(`Task: T\n\nDiff:\n+secretDiffLine${rules}`)).toBe('')
    expect(cleanUserEventText('Run this step again on the current state of the worktree.\n\nTask: T')).toBe('')
    expect(cleanUserEventText('Plain follow-up on resumed session')).toBe('Plain follow-up on resumed session')
    expect(cleanUserEventText(`PR follow-up\n\n${PR_RULES_REMINDER}`)).toBe('PR follow-up')
    expect(cleanUserEventText(`Task: T\n\nInstruction from the user:\nUse trigram FTS5${rules}`)).toBe('Use trigram FTS5')
    expect(cleanUserEventText(`Prompt\n\nYou asked the user: Which tokenizer?\nTheir answer: trigram please${rules}`)).toBe('trigram please')
    expect(cleanUserEventText(`Prompt\n\nMessage from the user:\ncheck edge cases${rules}`)).toBe('check edge cases')
    expect(cleanUserEventText(`Prompt\n\n${PR_RULES_REMINDER}${rules}\n\nFollow-up from user:\ncheck line 42`)).toBe('check line 42')
  })

  it('folds streamed text chunks across tool calls and strips artifact bodies, tools, and thinking', () => {
    const text = buildRunSearchText([
      { kind: 'user', text: `Task: T\n\n+boilerplateDiffToken${protocol({ questions: true })}` },
      { kind: 'thinking', text: 'secretInternalReasoningToken' },
      { kind: 'text', text: 'First I inspected ' },
      { kind: 'text', text: 'setPrComment' },
      { kind: 'text', text: 'Drafts before running tools.' },
      { kind: 'tool', id: 't1', name: 'read_file', input: { Path: '/secretToolInput' }, output: 'secretToolOutputBlob', done: true },
      { kind: 'text', text: 'Now saving plan.\n<artifact name="plan.md">\nsecretArtifactBodyInsideStream\n</artifact>\nAll good!\n[DONE]' },
      { kind: 'turn_end', ok: true, response: 'Now saving plan.\n<artifact name="plan.md">\nsecretArtifactBodyInsideStream\n</artifact>\nAll good!\n[DONE]' }
    ], 'All good!')

    expect(text).toContain('First I inspected setPrCommentDrafts before running tools.')
    expect(text).toContain('All good!')
    expect(text).not.toContain('boilerplateDiffToken')
    expect(text).not.toContain('secretInternalReasoningToken')
    expect(text).not.toContain('secretToolInput')
    expect(text).not.toContain('secretToolOutputBlob')
    expect(text).not.toContain('secretArtifactBodyInsideStream')
    expect(text).not.toContain('[DONE]')
  })

  it('merges overlapping highlight intervals without nesting markers', () => {
    const res = highlightTerms('Fix TaskDialog', ['Task', 'Dialog', 'askDia'])
    expect(res.matched).toBe(true)
    expect(res.text).toBe(`Fix ${MARK_START}TaskDialog${MARK_END}`)
  })
})

describe('db.search with FTS5 trigram index', () => {
  const setup = () => {
    const db = createDb(':memory:')
    const b1 = db.createBoard('Alpha', '/repo-a', 'main', 'antigravity')
    const b2 = db.createBoard('Beta', '/repo-b', 'main', 'antigravity')
    const cols1 = db.getBoard(b1).columns
    const cols2 = db.getBoard(b2).columns
    return { db, b1, b2, cols1, cols2 }
  }

  it('matches mid-identifier substrings via trigram across titles, descriptions, sessions, artifacts, and epics', () => {
    const { db, b1, cols1 } = setup()
    const t1 = db.createTask(b1, cols1[0].id, 'Refactor TaskDialog', 'Clean up PrCommentDraftsPanel props')
    const run = db.createRun({ task_id: t1, column_id: cols1[2].id, harness: 'claude', model: 'sonnet' })

    // Streamed deltas do NOT index until a turn boundary arrives
    db.appendEvent(run, { kind: 'text', text: 'Implemented ' })
    db.appendEvent(run, { kind: 'text', text: 'syncRunSearch' })
    db.appendEvent(run, { kind: 'text', text: 'Trigger in sqlite.' })
    db.appendEvent(run, { kind: 'tool', id: '1', name: 'bash', output: 'noiseOnlyToolDump', done: true })
    expect(db.search('RunSearchTrigger', { boardId: b1 })).toEqual([])

    // Turn boundary flushes folded chunks into FTS
    db.appendEvent(run, { kind: 'turn_end', ok: true, response: 'Done [DONE]' })

    db.saveArtifact({
      task_id: t1,
      run_id: run,
      column_id: cols1[1].id,
      name: 'architecture-plan.md',
      content: 'Use DatabaseSync virtual table with trigram tokenizer.'
    })

    const epicId = db.createEpic(b1, 'Search Epic', 'Global Cmd+K palette', '#10b981')
    db.setEpicDraft(epicId, [{ title: 'Add KeyboardNavShortcut', description: 'Arrow navigation', blockedBy: [] }])

    // 1. Mid-word camelCase match in task title
    const byTitle = db.search('Dialog', { boardId: b1 })
    expect(byTitle).toHaveLength(1)
    expect(byTitle[0]).toMatchObject({ kind: 'task', taskId: t1 })
    expect((byTitle[0] as TaskSearchResult).titleSnippet).toBe(`Refactor Task${MARK_START}Dialog${MARK_END}`)

    // 2. Mid-word camelCase match in description
    const byDesc = db.search('CommentDrafts', { boardId: b1 })
    expect(byDesc).toHaveLength(1)
    expect((byDesc[0] as TaskSearchResult).hits[0]).toMatchObject({ kind: 'description' })
    expect(stripMarks((byDesc[0] as TaskSearchResult).hits[0].snippet)).toContain('PrCommentDraftsPanel')

    // 3. Folded streamed chunks across chunks in session conversation (and tool noise excluded)
    const bySession = db.search('RunSearchTrigger', { boardId: b1 })
    expect(bySession).toHaveLength(1)
    expect((bySession[0] as TaskSearchResult).hits).toEqual([
      expect.objectContaining({
        kind: 'session',
        runId: run,
        columnName: 'Build',
        harness: 'claude'
      })
    ])
    expect(db.search('noiseOnlyToolDump', { boardId: b1 })).toEqual([])

    // 4. Saved artifact match (by name and by content)
    const byArt = db.search('DatabaseSync', { boardId: b1 })
    expect(byArt).toHaveLength(1)
    expect((byArt[0] as TaskSearchResult).hits[0]).toMatchObject({
      kind: 'artifact',
      artifactName: 'architecture-plan.md'
    })

    // 5. Epic match (including pending draft task titles)
    const byEpicDraft = db.search('KeyboardNav', { boardId: b1 })
    expect(byEpicDraft).toHaveLength(1)
    expect(byEpicDraft[0]).toMatchObject({
      kind: 'epic',
      epicId,
      title: 'Search Epic'
    })
    expect(stripMarks((byEpicDraft[0] as EpicSearchResult).snippet)).toContain('KeyboardNavShortcut')
  })

  it('groups multiple hits under the same ticket and ranks title matches above chatty session hits', () => {
    const { db, b1, cols1 } = setup()
    const chattyTask = db.createTask(b1, cols1[0].id, 'General cleanup', 'Routine maintenance notes containing alphaToken')
    for (let i = 0; i < 3; i++) {
      const r = db.createRun({ task_id: chattyTask, column_id: cols1[2].id, harness: 'claude', model: '' })
      db.appendEvent(r, { kind: 'user', text: `Check alphaToken occurrence ${i}` })
      db.finishRun(r, true, Array.from({ length: 10 }, () => 'alphaToken').join(' '))
    }
    db.saveArtifact({ task_id: chattyTask, run_id: 1, column_id: cols1[1].id, name: 'notes.md', content: 'More alphaToken details' })

    const titleTask = db.createTask(b1, cols1[0].id, 'Fix alphaToken bug', '')

    const results = db.search('alphaToken', { boardId: b1 })
    expect(results.map((r) => r.kind === 'task' && r.taskId)).toEqual([titleTask, chattyTask])

    const grouped = results[1] as TaskSearchResult
    expect(grouped.hits).toHaveLength(3)
    expect(grouped.moreHits).toBe(2) // 1 description + 3 runs + 1 artifact = 5 sub-hits total → 3 shown + 2 more
  })

  it('supports cross-field multi-term queries (title + session) without fake single-term session sub-hits', () => {
    const { db, b1, cols1 } = setup()
    const t = db.createTask(b1, cols1[0].id, 'Fix OAuth callback', 'Redirect flow')
    const r = db.createRun({ task_id: t, column_id: cols1[2].id, harness: 'pi', model: '' })
    db.appendEvent(r, { kind: 'turn_end', ok: true, response: 'The refresh token expired during handshake.\n[DONE]' })

    // Single-term query matching only title does NOT fabricate a session sub-hit
    const single = db.search('OAuth', { boardId: b1 })
    expect(single).toHaveLength(1)
    expect((single[0] as TaskSearchResult).hits).toEqual([])

    // Multi-term query spanning task title ("OAuth") + session ("refresh") finds the ticket and highlights both
    const cross = db.search('oauth refresh', { boardId: b1 })
    expect(cross).toHaveLength(1)
    const hit = cross[0] as TaskSearchResult
    expect(hit.taskId).toBe(t)
    expect(hit.titleSnippet).toContain(`${MARK_START}OAuth${MARK_END}`)
    expect(hit.hits).toHaveLength(1)
    expect(hit.hits[0]).toMatchObject({ kind: 'session', runId: r })
    expect(hit.hits[0].snippet).toContain(`${MARK_START}refresh${MARK_END}`)
  })

  it('handles 1-2 char queries, #id / PR number fast-paths, board scoping, archived filtering, and cascade deletes', () => {
    const { db, b1, b2, cols1, cols2 } = setup()
    const t1 = db.createTask(b1, cols1[4].id, 'Upgrade db layer', 'SQLite WAL tuning') // Done column
    db.setTaskState(t1, { pr_number: 77 })
    const t2 = db.createTask(b2, cols2[0].id, 'Other board db card', '')

    // 2-char query ("db") scoped to b1 vs all boards
    expect(db.search('db', { boardId: b1 }).map((r) => r.kind === 'task' && r.taskId)).toEqual([t1])
    expect(db.search('db', { boardId: null })).toHaveLength(2)

    // #PR fast-path
    expect(db.search('#77', { boardId: b1 })[0]).toMatchObject({ kind: 'task', taskId: t1, prNumber: 77 })

    // Archive Done column: excluded by default, included with includeArchived: true
    db.archiveDone(cols1[4].id)
    expect(db.search('SQLite', { boardId: b1 })).toEqual([])
    const withArchived = db.search('SQLite', { boardId: b1, includeArchived: true })
    expect(withArchived).toHaveLength(1)
    expect(withArchived[0]).toMatchObject({ kind: 'task', taskId: t1, archived: true })

    // Deleting task & board cascades cleanly out of search_fts
    db.deleteTask(t1)
    expect(db.search('SQLite', { boardId: null, includeArchived: true })).toEqual([])
    db.deleteBoard(b2)
    expect(db.search('db', { boardId: null, includeArchived: true })).toEqual([])
  })

  it('backfills existing tasks, artifacts, epics, and historical run_events when upgrading from user_version 12', () => {
    const dir = mkdtempSync(join(tmpdir(), 'baton-search-mig-'))
    const file = join(dir, 'legacy.db')

    // Build a pre-step-13 database (user_version = 12)
    {
      const raw = new DatabaseSync(file)
      raw.exec(`
        PRAGMA foreign_keys = ON;
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE boards (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, repo_path TEXT NOT NULL, base_branch TEXT NOT NULL, finish_mode TEXT NOT NULL DEFAULT 'merge');
        CREATE TABLE columns (id INTEGER PRIMARY KEY AUTOINCREMENT, board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE, name TEXT NOT NULL, position INTEGER NOT NULL, is_done INTEGER NOT NULL DEFAULT 0, finish_on_enter INTEGER NOT NULL DEFAULT 0, trigger_json TEXT);
        CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE, column_id INTEGER NOT NULL REFERENCES columns(id), position INTEGER NOT NULL, epic_id INTEGER, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', branch TEXT, worktree_path TEXT, status TEXT NOT NULL DEFAULT 'idle', merged_at TEXT, pr_url TEXT, finish_error TEXT, merge_base TEXT, auto_start INTEGER NOT NULL DEFAULT 0, queued_at INTEGER, queued_resume INTEGER NOT NULL DEFAULT 0, queued_message TEXT, archived_at TEXT, attention TEXT, published_at TEXT, finished_at TEXT, failure_bounces INTEGER NOT NULL DEFAULT 0, harness TEXT, model TEXT, pr_number INTEGER, pr_comment_drafts_json TEXT);
        CREATE TABLE runs (id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, column_id INTEGER NOT NULL, harness TEXT NOT NULL, model TEXT NOT NULL, prompt TEXT NOT NULL DEFAULT '', started_at TEXT NOT NULL DEFAULT (datetime('now')), ended_at TEXT, ok INTEGER, summary TEXT, session_id TEXT, question TEXT);
        CREATE TABLE run_events (id INTEGER PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE, event TEXT NOT NULL);
        CREATE TABLE artifacts (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, run_id INTEGER NOT NULL, column_id INTEGER NOT NULL, name TEXT NOT NULL, content TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE (task_id, name));
        CREATE TABLE epics (id INTEGER PRIMARY KEY AUTOINCREMENT, board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', color TEXT NOT NULL DEFAULT '#6366f1', draft_json TEXT, attention TEXT);
        CREATE TABLE task_deps (task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, blocked_by_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, PRIMARY KEY (task_id, blocked_by_id));
        CREATE TABLE review_comments (id TEXT PRIMARY KEY, task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, step_id TEXT NOT NULL, file TEXT, line INTEGER, body TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));
        PRAGMA user_version = 12;

        INSERT INTO boards (id, name, repo_path, base_branch) VALUES (1, 'Legacy', '/repo', 'main');
        INSERT INTO columns (id, board_id, name, position) VALUES (1, 1, 'Build', 0);
        INSERT INTO tasks (id, board_id, column_id, position, title, description) VALUES (5, 1, 1, 0, 'Legacy ticket', 'Historical description');
        INSERT INTO runs (id, task_id, column_id, harness, model, question) VALUES (9, 5, 1, 'antigravity', '', 'Should we cache tokens?');
        INSERT INTO run_events (run_id, event) VALUES
          (9, '{"kind":"text","text":"Investigating "}'),
          (9, '{"kind":"text","text":"legacyBackfillConversation"}'),
          (9, '{"kind":"tool","id":"1","name":"grep","output":"legacyToolNoise","done":true}');
        INSERT INTO artifacts (task_id, run_id, column_id, name, content) VALUES (5, 9, 1, 'spec.md', 'legacyArtifactSpecContent');
        INSERT INTO epics (id, board_id, title, description) VALUES (2, 1, 'LegacyEpic', 'Epic migration check');
      `)
      raw.close()
    }

    const db = createDb(file)
    expect(db.search('BackfillConversation')).toHaveLength(1)
    expect(db.search('cache tokens')).toHaveLength(1)
    expect(db.search('ArtifactSpecContent')).toHaveLength(1)
    expect(db.search('LegacyEpic')).toHaveLength(1)
    expect(db.search('legacyToolNoise')).toEqual([])
    db.close()
  })
})
