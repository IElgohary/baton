import { basename, join } from 'node:path'
import { writeFileSync } from 'node:fs'
import type { Locator, Page } from '@playwright/test'
import { expect, test, type ClaudeQA } from './app'

test.use({ useFakeClaude: true })

const button = (page: Page | Locator, name: string) => page.getByRole('button', { name, exact: true })

async function settings(page: Page) {
  await button(page, 'Settings').click()
}

async function add(page: Page, name: string) {
  await button(page, 'Add harness').click()
  await page.getByRole('textbox', { name: 'Harness name' }).fill(name)
  await button(page, 'Add').click()
  await expect(page.getByText(name, { exact: true })).toBeVisible()
}

const column = (page: Page, name: string) => page.getByRole('button', { name: new RegExp('^' + name + ' [0-9]') })
async function board(page: Page, name = 'sample-repo') {
  await page.getByRole('navigation').getByRole('button', { name: new RegExp('^' + name + '(?: |$)') }).click()
  await expect(page.getByRole('main').getByText(name, { exact: true })).toBeVisible()
}

const org = (dir: string) => 'QA Organization ' + basename(dir)
const addedDirs = (claude: ClaudeQA) => [...new Set(claude.calls()
  .filter(({ args, configDir }) => configDir && args.join(' ') === 'auth status')
  .map(({ configDir }) => configDir!))]
const sessions = (claude: ClaudeQA) => claude.calls().filter(({ args }) => args.includes('--input-format'))

async function addAccount(page: Page, claude: ClaudeQA, name: string) {
  const before = addedDirs(claude)
  await add(page, name)
  await expect(accountRow(page, name)).toContainText('Not signed in')
  await expect(button(accountRow(page, name), 'Sign in')).toBeEnabled()
  const newDirs = () => addedDirs(claude).filter((dir) => !before.includes(dir))
  await expect.poll(newDirs).toHaveLength(1)
  const [dir] = newDirs()
  expect(dir).toBe(join(claude.root, 'data', 'harnesses', basename(dir)))
  // Simulate completing the terminal login, then use the UI to discover the new status.
  claude.signIn(dir)
  await button(page, '↻ Recheck').click()
  await expect(accountRow(page, name)).toContainText(org(dir))
  return dir
}

const accountRow = (page: Page, name: string) => page.getByText(name, { exact: true })
  .locator('xpath=ancestor::div[.//button[normalize-space(.)="Sign in"]][1]/parent::div')

async function secondBoard(page: Page, picker: { choose: () => Promise<void> }) {
  await picker.choose()
  await button(page.getByRole('navigation'), '+').click()
  await expect(button(page, 'second-repo')).toBeVisible()
  await board(page, 'second-repo')
}

async function columnSettings(page: Page) {
  await column(page, 'Plan').getByRole('button', { name: 'Configure column' }).click()
  return page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Column: Plan' }) })
}

async function configurePlan(page: Page, name: string, prompt = 'Reply to the QA card') {
  const dialog = await columnSettings(page)
  await dialog.getByRole('combobox', { name: 'Harness' }).selectOption({ label: name })
  await dialog.getByRole('textbox', { name: 'Prompt' }).fill(prompt)
  await dialog.getByRole('combobox', { name: 'On success' }).selectOption({ label: 'Stay in this column' })
  await button(dialog, 'Save').click()
  await expect(dialog).toBeHidden()
}

const cardButton = (page: Page, title: string) => page.getByRole('button', { name: new RegExp('^' + title + ' #') })

async function makeCard(page: Page, title: string) {
  await button(page, '+ Add task').first().click()
  await page.getByPlaceholder('Task title').fill(title)
  await page.keyboard.press('Enter')
  await expect(cardButton(page, title)).toBeVisible()
}

async function runPlan(page: Page, title: string) {
  await makeCard(page, title)
  const card = cardButton(page, title)
  const from = (await card.boundingBox())!
  const to = (await column(page, 'Plan').boundingBox())!
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
  await page.mouse.down()
  await page.mouse.move(to.x + to.width / 2, from.y + from.height / 2, { steps: 12 })
  await page.mouse.up()
  await expect(column(page, 'Plan')).toHaveAccessibleName(/Plan [1-9]/)
}

async function limits(page: Page) {
  await button(page, 'Analytics').click()
  await page.getByRole('tab', { name: '5-hour and weekly limits' }).click()
  return page.getByRole('region', { name: 'Provider limits' })
}

const panel = (page: Page, region: Locator, name: string) => region.getByRole('listitem').filter({
  has: page.getByText(name, { exact: true })
})

test('added accounts show separate organizations and preserve the built-in row', async ({ page, claude }) => {
  await settings(page)
  const builtin = page.getByText('Claude Code', { exact: true })
    .locator('xpath=ancestor::div[contains(., "Signed in")][1]')
  await expect(builtin).toContainText('Signed in')
  const baseline = await builtin.textContent()
  const work = await addAccount(page, claude, 'Work')
  const personal = await addAccount(page, claude, 'Personal')
  expect(work).not.toBe(personal)
  await expect(accountRow(page, 'Work')).toContainText(org(work))
  await expect(accountRow(page, 'Work')).not.toContainText(org(personal))
  await expect(accountRow(page, 'Personal')).not.toContainText(org(work))
  await expect(builtin).toHaveText(baseline!)
})

test('harness names enforce empty, duplicate and length boundaries', async ({ page }) => {
  await settings(page)
  await add(page, 'Work')
  await button(page, 'Add harness').click()
  const input = page.getByRole('textbox', { name: 'Harness name' })
  for (const empty of ['', '   ']) {
    await input.fill(empty)
    await button(page, 'Add').click()
    await expect(input).toBeVisible()
    await expect(button(page, 'Remove')).toHaveCount(1)
  }
  for (const duplicate of ['work', 'claude code']) {
    await input.fill(duplicate)
    await button(page, 'Add').click()
    await expect(page.getByText(/already|duplicate/i)).toBeVisible()
    await expect(input).toBeVisible()
    await expect(page.getByText(duplicate, { exact: true })).toHaveCount(0)
  }
  const max = 'A'.repeat(40)
  await input.fill(max + 'B')
  await expect(input).toHaveValue(max)
  await button(page, 'Add').click()
  await expect(page.getByText(max, { exact: true })).toBeVisible()
  await expect(page.getByText(max + 'B', { exact: true })).toHaveCount(0)
})

test('two boards run simultaneously with different account directories', async ({ page, claude, repositoryPicker }) => {
  await settings(page)
  const work = await addAccount(page, claude, 'Work')
  const personal = await addAccount(page, claude, 'Personal')
  await board(page)
  await configurePlan(page, 'Work', 'Hold for concurrent QA')
  await secondBoard(page, repositoryPicker)
  await configurePlan(page, 'Personal', 'Hold for concurrent QA')
  await board(page)
  await runPlan(page, 'Work card')
  await expect(cardButton(page, 'Work card')).toHaveAccessibleName(/Running/)
  await expect.poll(() => sessions(claude).map(({ configDir }) => configDir)).toEqual([work])
  await board(page, 'second-repo')
  await runPlan(page, 'Personal card')
  await expect.poll(() => sessions(claude).map(({ configDir }) => configDir)).toEqual([work, personal])
  // Neither fake returns its result until both processes have been observed alive.
  for (const { pid } of sessions(claude)) process.kill(pid, 0)
  writeFileSync(join(claude.root, 'release-sessions'), '')
  for (const [name, title] of [['sample-repo', 'Work card'], ['second-repo', 'Personal card']]) {
    await board(page, name)
    await cardButton(page, title).click()
    await page.getByRole('tab', { name: /^Activity/ }).click()
    await expect(page.getByText('Fake Claude finished', { exact: true })).toBeVisible()
    await button(page.getByRole('dialog', { name: title }), 'Close').click()
  }

  await board(page)
  await configurePlan(page, 'Claude Code')
  await runPlan(page, 'Built-in card')
  await expect.poll(() => sessions(claude).map(({ configDir }) => configDir)).toEqual([work, personal, null])
})

test('Limits provides a separate panel for each account', async ({ page }) => {
  await settings(page)
  await add(page, 'Work')
  await add(page, 'Personal')
  const region = await limits(page)
  for (const name of ['Work', 'Personal', 'Claude Code']) {
    const item = panel(page, region, name)
    await expect(item.getByRole('heading', { name: '5-hour limit' })).toBeVisible()
    await expect(item.getByRole('heading', { name: 'Weekly limit' })).toBeVisible()
  }
})

test('rename updates labels and keeps the same account directory', async ({ page, claude }) => {
  await settings(page)
  const dir = await addAccount(page, claude, 'Work')
  await board(page)
  await configurePlan(page, 'Work')
  await runPlan(page, 'Before rename')
  await cardButton(page, 'Before rename').click()
  // A card that is still running opens on Activity.
  await page.getByRole('tab', { name: 'Overview' }).click()
  await page.getByRole('combobox', { name: 'Agent' }).selectOption({ label: 'Work' })
  await page.getByRole('tab', { name: /^Activity/ }).click()
  await expect(page.getByText('Fake Claude finished', { exact: true })).toBeVisible()
  await button(page.getByRole('dialog', { name: 'Before rename' }), 'Close').click()
  await settings(page)
  await button(accountRow(page, 'Work'), 'Rename').click()
  await page.getByRole('textbox', { name: 'Rename Work' }).fill('Company')
  await button(page, 'Save').click()
  await expect(accountRow(page, 'Company')).toContainText(org(dir))
  await expect(page.getByText('Work', { exact: true })).toHaveCount(0)
  const region = await limits(page)
  await expect(panel(page, region, 'Company')).toBeVisible()
  await expect(panel(page, region, 'Work')).toHaveCount(0)
  await page.getByRole('tab', { name: 'Usage', exact: true }).click()
  const usage = page.getByRole('tabpanel', { name: 'Usage' })
  await usage.getByText('Filters, pricing and billing', { exact: true }).click()
  const companyFilter = usage.getByRole('combobox').filter({
    has: page.getByRole('option', { name: 'Company', exact: true })
  })
  await companyFilter.selectOption({ label: 'Company' })
  await expect(companyFilter.getByRole('option', { name: 'Work', exact: true })).toHaveCount(0)
  await board(page)
  const config = await columnSettings(page)
  await expect(config.getByRole('option', { name: 'Company', exact: true })).toHaveJSProperty('selected', true)
  await expect(config.getByRole('option', { name: 'Work', exact: true })).toHaveCount(0)
  await button(config, 'Cancel').click()
  await cardButton(page, 'Before rename').click()
  const dialog = page.getByRole('dialog', { name: 'Before rename' })
  await expect(dialog.getByRole('combobox', { name: 'Agent' }).getByRole('option', { name: 'Company', exact: true }))
    .toHaveJSProperty('selected', true)
  await expect(dialog.getByRole('combobox', { name: 'Agent' }).getByRole('option', { name: 'Work', exact: true })).toHaveCount(0)
  await dialog.getByRole('tab', { name: /^Activity/ }).click()
  await expect(dialog.getByText('Company · default model', { exact: true })).toBeVisible()
  await button(dialog, 'Close').click()
  await runPlan(page, 'After rename')
  await expect.poll(() => sessions(claude).map(({ configDir }) => configDir)).toEqual([dir, dir])
})

async function remove(page: Page) {
  const confirmation = page.waitForEvent('dialog')
  await Promise.all([button(page, 'Remove').click(), confirmation.then((dialog) => dialog.accept())])
}

test('removal reports boards with column or card references and succeeds once cleared', async ({ page, repositoryPicker }) => {
  await settings(page)
  await add(page, 'Work')
  await board(page)
  await configurePlan(page, 'Work')
  await secondBoard(page, repositoryPicker)
  await makeCard(page, 'Pinned card')
  await cardButton(page, 'Pinned card').click()
  const card = page.getByRole('dialog', { name: 'Pinned card' })
  await card.getByRole('combobox', { name: 'Agent' }).selectOption({ label: 'Work' })
  await button(card, 'Close').click()
  await settings(page)
  await remove(page)
  await expect(page.locator('main').getByText(/sample-repo.*second-repo|second-repo.*sample-repo/)).toBeVisible()
  await board(page)
  await configurePlan(page, 'Claude Code')
  await settings(page)
  await remove(page)
  const error = page.locator('main').getByText(/second-repo/)
  await expect(error).toBeVisible()
  await expect(error).not.toContainText('sample-repo')
  await board(page, 'second-repo')
  await cardButton(page, 'Pinned card').click()
  await card.getByRole('combobox', { name: 'Agent' }).selectOption({ label: 'Column default (set by each ⚡ column)' })
  await button(card, 'Close').click()
  await settings(page)
  await remove(page)
  await expect(page.getByText('Work', { exact: true })).toHaveCount(0)
})

test('a fresh board has only the built-in harnesses and Claude CLI gets no override', async ({ page, claude }) => {
  const dialog = await columnSettings(page)
  await expect(dialog.getByRole('combobox', { name: 'Harness' }).getByRole('option')).toHaveText([
    'Claude Code', 'Codex (not installed)', 'Antigravity (not installed)', 'pi (not installed)', 'OpenCode (not installed)'
  ])
  await button(dialog, 'Cancel').click()
  await configurePlan(page, 'Claude Code')
  await runPlan(page, 'Default card')
  await cardButton(page, 'Default card').click()
  await page.getByRole('tab', { name: /^Activity/ }).click()
  await expect(page.getByText('Fake Claude finished', { exact: true })).toBeVisible()
  expect(sessions(claude)).toHaveLength(1)
  expect([...new Set(claude.calls().map(({ configDir }) => configDir))]).toEqual([null])
})
