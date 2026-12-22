/// <reference lib="dom" />
import type { Locator, Page } from '@playwright/test'
import { expect, test } from './app'

const firstNote = 'Describe the initial storage design'
const secondNote = 'Switch to shared storage'
const oldLine = 'Store reports on the local disk.'
const newLine = 'Store reports in a shared bucket.'
const diagram = '```mermaid\nflowchart TD\n  Upload --> Storage\n```'

async function createEpic(page: Page) {
  const sidebar = page.getByRole('complementary')
  // The sidebar shows the Boards add button before the Epics add button.
  await sidebar.getByRole('button', { name: '+', exact: true }).last().click()
  const epic = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: /^Epic:/ }) })
  await expect(epic.getByRole('heading', { name: 'Epic: New epic' })).toBeVisible()
  return epic
}

function designSave(epic: Locator) {
  // The editor's Save appears above the epic summary's Save in the dialog footer.
  return epic.getByRole('button', { name: 'Save', exact: true }).first()
}

function markdownEditor(epic: Locator) {
  return epic.getByRole('textbox', { name: 'Markdown', exact: true })
}

function version(epic: Locator, number: number, note: string) {
  return epic.getByRole('listitem').getByRole('button', { name: new RegExp(`^v${number} User ${note}`) })
}

async function openTab(epic: Locator, name: 'Chat' | 'Design') {
  await epic.getByRole('tab', { name: new RegExp(`^${name}`) }).click()
}

async function expectEmptySections(epic: Locator) {
  await openTab(epic, 'Design')
  for (const label of ['Design', 'No design doc yet']) await expect(epic.getByRole('tabpanel').getByText(label, { exact: true })).toBeVisible()
  await openTab(epic, 'Chat')
  for (const label of ['Sessions', 'No chat sessions yet']) await expect(epic.getByRole('tabpanel').getByText(label, { exact: true })).toBeVisible()
}

async function saveFirstVersion(epic: Locator, content: string) {
  await openTab(epic, 'Design')
  await epic.getByRole('button', { name: 'Create design doc', exact: true }).click()
  await markdownEditor(epic).fill(content)
  await epic.getByRole('textbox', { name: 'Change note' }).fill(firstNote)
  await designSave(epic).click()
  await expect(version(epic, 1, firstNote)).toBeVisible()
}

async function saveSecondVersion(epic: Locator) {
  await epic.getByRole('button', { name: 'Edit', exact: true }).click()
  const editor = markdownEditor(epic)
  await expect(editor).toHaveValue(`## Architecture or approach\n\n${oldLine}`)
  await epic.getByRole('textbox', { name: 'Change note' }).fill(secondNote)
  await expect(designSave(epic)).toBeDisabled()
  await editor.fill(`## Architecture or approach\n\n${newLine}`)
  await designSave(epic).click()
  await expect(version(epic, 2, secondNote)).toBeVisible()
}

async function openComparison(epic: Locator) {
  await saveFirstVersion(epic, `## Architecture or approach\n\n${oldLine}`)
  await saveSecondVersion(epic)
  await epic.getByRole('button', { name: 'Compare', exact: true }).click()
  await expect(epic.getByText('v1 → v2', { exact: true })).toBeVisible()
  const removed = epic.getByText(oldLine, { exact: true })
  const added = epic.getByText(newLine, { exact: true })
  await expect(removed).toBeVisible()
  await expect(added).toBeVisible()
  // Each row displays its marker alongside the line text.
  await expect(removed.locator('..')).toHaveText(new RegExp(`^[-−]\\s*${oldLine}`))
  await expect(added.locator('..')).toHaveText(new RegExp(`^\\+\\s*${newLine}`))
  return { removed, added }
}

test.use({ colorScheme: 'light' })

test('a new epic has empty Design and Sessions sections', async ({ page }) => {
  await expectEmptySections(await createEpic(page))
})

test('the template saves as v1 by User and renders Mermaid with a source toggle', async ({ page }) => {
  const epic = await createEpic(page)
  await openTab(epic, 'Design')
  await epic.getByRole('button', { name: 'Create design doc', exact: true }).click()
  const editor = markdownEditor(epic)
  const template = await editor.inputValue()
  for (const heading of [
    'Context and problem',
    'Architecture or approach',
    'Diagrams',
    'Trade-offs and alternatives considered',
    'Decisions made',
    'Open questions'
  ]) {
    expect(template.split('\n')).toContain(`## ${heading}`)
  }
  const content = template.replace('## Diagrams\n', `## Diagrams\n\n${diagram}\n`)
  await editor.fill(content)

  const note = epic.getByRole('textbox', { name: 'Change note' })
  await expect(designSave(epic)).toBeDisabled()
  await note.fill('   ')
  await expect(designSave(epic)).toBeDisabled()
  await note.fill(firstNote)
  await designSave(epic).click()

  await expect(version(epic, 1, firstNote)).toBeVisible()
  await expect(epic.getByText(/^v1 · by user ·/i)).toBeVisible()
  const rendered = epic.getByRole('img', { name: /mermaid/i })
  await expect(rendered).toBeVisible()
  await epic.getByRole('button', { name: 'Source', exact: true }).click()
  await expect(epic.getByText(content, { exact: true })).toBeVisible()
  await expect(rendered).toBeHidden()
  await epic.getByRole('button', { name: 'Rendered', exact: true }).click()
  await expect(rendered).toBeVisible()
})

test('version history lists v2 before v1 and opens older and latest content', async ({ page }) => {
  const epic = await createEpic(page)
  await saveFirstVersion(epic, `## Architecture or approach\n\n${oldLine}`)
  await saveSecondVersion(epic)
  await expect(epic.getByRole('listitem')).toHaveText([
    new RegExp(`v2.*${secondNote}`),
    new RegExp(`v1.*${firstNote}`)
  ])
  await expect(epic.getByText(newLine, { exact: true })).toBeVisible()

  await version(epic, 1, firstNote).click()
  const older = epic.getByText('Viewing v1 (not latest)', { exact: true })
  await expect(older).toBeVisible()
  await expect(epic.getByText(oldLine, { exact: true })).toBeVisible()
  await expect(epic.getByText(newLine, { exact: true })).toBeHidden()

  await epic.getByRole('button', { name: 'Back to latest (v2)', exact: true }).click()
  await expect(older).toBeHidden()
  await expect(epic.getByText(newLine, { exact: true })).toBeVisible()
})

test('comparison shows removed and added lines and reports identical versions', async ({ page }) => {
  const epic = await createEpic(page)
  const { removed, added } = await openComparison(epic)
  await epic.getByRole('combobox', { name: 'Compare base version' })
    .selectOption({ label: `v2 (user — ${secondNote})` })
  await expect(epic.getByText('v2 → v2', { exact: true })).toBeVisible()
  await expect(epic.getByText('No changes', { exact: true })).toBeVisible()
  await expect(removed).toBeHidden()
  await expect(added).toBeHidden()
})

test('invalid Mermaid preserves its source and displays a rendering error', async ({ page }) => {
  const epic = await createEpic(page)
  const invalid = 'flowchart TD\n  Upload -->'
  await saveFirstVersion(epic, ['## Diagrams', '', '```mermaid', invalid, '```'].join('\n'))
  await expect(epic.getByText(/couldn.t render/i)).toBeVisible()
  await expect(epic.getByText(invalid, { exact: true })).toBeVisible()
  await epic.getByRole('button', { name: 'Source', exact: true }).click()
  await expect(epic.getByText(/```mermaid\s+flowchart TD\s+Upload -->\s+```/)).toBeVisible()
})

test('a saved epic without a design doc can be reopened and keeps its summary', async ({ page }) => {
  const epic = await createEpic(page)
  const title = 'Report delivery'
  const summary = 'Make completed reports available to the team.'
  await epic.getByRole('textbox', { name: 'Title', exact: true }).fill(title)
  await epic.getByRole('textbox', { name: 'Description', exact: true }).fill(summary)
  await epic.getByRole('button', { name: 'Save', exact: true }).click()
  const sidebar = page.getByRole('complementary')
  await expect(sidebar.getByRole('button', { name: /^Report delivery 0\/0$/ })).toBeVisible()
  await expect(epic).toBeHidden()

  await sidebar.getByRole('button', { name: '✎', exact: true }).click()
  await expect(epic.getByRole('heading', { name: `Epic: ${title}` })).toBeVisible()
  await expect(epic.getByRole('textbox', { name: 'Description', exact: true })).toHaveValue(summary)
  await expectEmptySections(epic)
})

test.describe('dark mode', () => {
  test.use({ colorScheme: 'dark' })

  test('removed and added lines have distinct red and green diff backgrounds', async ({ page }) => {
    const epic = await createEpic(page)
    const { removed, added } = await openComparison(epic)
    expect(await page.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches)).toBe(true)
    const background = (line: Locator) => line.locator('..').evaluate((row) => {
      // Canvas resolves the browser's computed colour (including OKLCH) into sRGB.
      const canvas = document.createElement('canvas')
      const context = canvas.getContext('2d')!
      context.fillStyle = getComputedStyle(row).backgroundColor
      context.fillRect(0, 0, 1, 1)
      return Array.from(context.getImageData(0, 0, 1, 1).data)
    })

    const [red, removedGreen, removedBlue, removedAlpha] = await background(removed)
    const [addedRed, green, addedBlue, addedAlpha] = await background(added)
    expect(removedAlpha).toBeGreaterThan(0)
    expect(red).toBeGreaterThan(Math.max(removedGreen, removedBlue))
    expect(addedAlpha).toBeGreaterThan(0)
    expect(green).toBeGreaterThan(Math.max(addedRed, addedBlue))
  })
})
