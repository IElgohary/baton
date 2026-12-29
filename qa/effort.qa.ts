import { expect, test } from './app'
import type { Page } from '@playwright/test'

const openColumn = async (page: Page, name: string) => {
  await page.getByRole('button', { name: new RegExp(`^${name} \\d`) }).getByRole('button', { name: 'Configure column' }).click()
  const dialog = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: `Column: ${name}` }) })
  await expect(dialog).toBeVisible()
  return dialog
}
const summary = (page: Page, name: string) => page.getByRole('button', { name: new RegExp(`^${name} \\d`) })
const save = async (page: Page) => {
  await page.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
}
const addCard = async (page: Page, title: string) => {
  await page.getByRole('button', { name: '+ Add task' }).first().click()
  await page.getByPlaceholder('Task title').fill(title)
  await page.keyboard.press('Enter')
  await expect(page.getByText(title)).toBeVisible()
}
const openCard = async (page: Page, title: string) => {
  await page.getByText(title).click()
  const panel = page.getByRole('dialog', { name: title })
  await expect(panel).toBeVisible()
  return panel
}
const closeCard = async (page: Page) => {
  await page.getByRole('button', { name: 'Close' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
}
const reload = async (page: Page) => {
  await page.reload()
  await expect(page.getByText('Backlog', { exact: true }).first()).toBeVisible()
}

test.describe('column settings', () => {
  test('saving high effort on a column shows in the summary and survives a reload', async ({ page }) => {
    const dialog = await openColumn(page, 'Plan')
    await expect(dialog.getByLabel('Effort')).toHaveValue('')
    await expect(dialog.getByLabel('Effort').locator('option:checked')).toHaveText('Harness default')
    await dialog.getByLabel('Harness').selectOption({ label: 'Claude Code (not installed)' })
    await dialog.getByLabel('Effort').selectOption({ label: 'high' })
    await save(page)
    await expect(summary(page, 'Plan')).toContainText('default model · high effort')

    await reload(page)
    await expect(summary(page, 'Plan')).toContainText('default model · high effort')
    const again = await openColumn(page, 'Plan')
    await expect(again.getByLabel('Effort')).toHaveValue('high')
  })

  test('a second runner in a read-only column keeps its own effort', async ({ page }) => {
    const dialog = await openColumn(page, 'Plan')
    await dialog.getByLabel('Effort').first().selectOption({ label: 'high' })
    await dialog.getByRole('button', { name: '+ Add runner' }).click()
    await expect(dialog.getByLabel('Effort')).toHaveCount(2)
    // The new runner may start as a copy of runner 1; either way it has its own dropdown, set to a different level below.
    await dialog.getByLabel('Effort').nth(1).selectOption({ label: 'low' })
    await save(page)

    const again = await openColumn(page, 'Plan')
    await expect(again.getByLabel('Effort')).toHaveCount(2)
    await expect(again.getByLabel('Effort').first()).toHaveValue('high')
    await expect(again.getByLabel('Effort').nth(1)).toHaveValue('low')
    await reload(page)
    const reloaded = await openColumn(page, 'Plan')
    await expect(reloaded.getByLabel('Effort').first()).toHaveValue('high')
    await expect(reloaded.getByLabel('Effort').nth(1)).toHaveValue('low')
  })

  test('changing the model keeps the effort, changing the harness resets it', async ({ page }) => {
    const dialog = await openColumn(page, 'Plan')
    await dialog.getByLabel('Effort').selectOption({ label: 'high' })
    await dialog.getByLabel(/^Model/).fill('some-model')
    await expect(dialog.getByLabel('Effort')).toHaveValue('high')
    await dialog.getByLabel(/^Model/).fill('another-model')
    await expect(dialog.getByLabel('Effort')).toHaveValue('high')
    await dialog.getByLabel('Harness').selectOption({ label: 'Codex (not installed)' })
    await expect(dialog.getByLabel('Effort')).toHaveValue('')
    await expect(dialog.getByLabel('Effort').locator('option:checked')).toHaveText('Harness default')
  })

  test('choosing the default again removes the effort from the summary', async ({ page }) => {
    let dialog = await openColumn(page, 'Plan')
    await dialog.getByLabel('Effort').selectOption({ label: 'high' })
    await save(page)
    await expect(summary(page, 'Plan')).toContainText('high effort')

    dialog = await openColumn(page, 'Plan')
    await dialog.getByLabel('Effort').selectOption({ label: 'Harness default' })
    await save(page)
    await expect(summary(page, 'Plan')).toContainText('default model')
    await expect(summary(page, 'Plan')).not.toContainText('effort')
    await reload(page)
    await expect(summary(page, 'Plan')).not.toContainText('effort')
    dialog = await openColumn(page, 'Plan')
    await expect(dialog.getByLabel('Effort')).toHaveValue('')
  })

  test('each harness lists its levels; Antigravity offers levels too', async ({ page }) => {
    const dialog = await openColumn(page, 'Plan')
    const effort = dialog.getByLabel('Effort')
    for (const harness of ['Claude Code', 'Codex', 'Antigravity', 'pi', 'OpenCode']) {
      await dialog.getByLabel('Harness').selectOption({ label: `${harness} (not installed)` })
      await expect(effort).toBeEnabled()
      const options = await effort.locator('option').allTextContents()
      expect(options[0]).toBe('Harness default')
      expect(options.length, `${harness} should list levels`).toBeGreaterThan(1)
      expect(options).toContain('high')
    }
  })

  test('a column without an agent has no effort dropdown', async ({ page }) => {
    const dialog = await openColumn(page, 'Backlog')
    await expect(dialog.getByLabel('Effort')).toHaveCount(0)
  })
})

test.describe('card settings', () => {
  test('a card in Backlog without an agent has a disabled effort asking for an agent', async ({ page }) => {
    await addCard(page, 'No agent')
    const panel = await openCard(page, 'No agent')
    await expect(panel.getByLabel('Effort')).toBeDisabled()
    await expect(panel.getByLabel('Effort').locator('option:checked')).toHaveText('Column default')
    await expect(panel.getByText('Choose an agent to set the effort.')).toBeVisible()
  })

  test('the effort chosen on a card is saved', async ({ page }) => {
    await addCard(page, 'Effortful')
    let panel = await openCard(page, 'Effortful')
    await panel.getByLabel('Agent').selectOption({ label: 'Claude Code (not installed)' })
    await expect(panel.getByLabel('Effort')).toBeEnabled()
    await expect(panel.getByLabel('Effort').locator('option:checked')).toHaveText('Harness default')
    await panel.getByLabel('Effort').selectOption({ label: 'high' })
    await closeCard(page)

    await reload(page)
    panel = await openCard(page, 'Effortful')
    await expect(panel.getByLabel('Agent').locator('option:checked')).toHaveText('Claude Code (not installed)')
    await expect(panel.getByLabel('Effort')).toHaveValue('high')
  })

  test('on a card, changing the model keeps effort and changing the agent resets it', async ({ page }) => {
    await addCard(page, 'Resets')
    const panel = await openCard(page, 'Resets')
    await panel.getByLabel('Agent').selectOption({ label: 'Claude Code (not installed)' })
    await panel.getByLabel('Effort').selectOption({ label: 'high' })
    await panel.getByLabel('Model', { exact: true }).fill('some-model')
    await expect(panel.getByLabel('Effort')).toHaveValue('high')
    await panel.getByLabel('Agent').selectOption({ label: 'Codex (not installed)' })
    await expect(panel.getByLabel('Effort')).toHaveValue('')
    await expect(panel.getByLabel('Effort').locator('option:checked')).toHaveText('Harness default')
  })

  test('going back to the column default clears the card effort', async ({ page }) => {
    await addCard(page, 'Revert card')
    let panel = await openCard(page, 'Revert card')
    await panel.getByLabel('Agent').selectOption({ label: 'Claude Code (not installed)' })
    await panel.getByLabel('Effort').selectOption({ label: 'low' })
    await panel.getByLabel('Agent').selectOption({ index: 0 })
    await expect(panel.getByLabel('Effort')).toBeDisabled()
    await closeCard(page)
    panel = await openCard(page, 'Revert card')
    await expect(panel.getByLabel('Effort')).toBeDisabled()
    await expect(panel.getByLabel('Effort').locator('option:checked')).toHaveText('Column default')
  })
})

test.describe('other places', () => {
  test('the epic dialog has an Effort dropdown with the default selected', async ({ page }) => {
    await page.getByRole('button', { name: '+', exact: true }).nth(1).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('tab', { name: /^Chat/ }).click()
    await expect(dialog.getByLabel('Effort')).toBeEnabled()
    await expect(dialog.getByLabel('Effort').locator('option:checked')).toHaveText('Harness default')
    await dialog.getByLabel('Effort').selectOption({ label: 'high' })
    await dialog.getByLabel('Harness').selectOption({ label: 'Codex (not installed)' })
    await expect(dialog.getByLabel('Effort')).toHaveValue('')
  })

  test('the Add workflow dialog shows Effort after picking a template', async ({ page }) => {
    await page.getByRole('button', { name: '+ Add workflow' }).click()
    const dialog = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Add workflow' }) })
    await dialog.getByRole('button', { name: /^QA/ }).click()
    await expect(dialog.getByLabel('Effort')).toBeEnabled()
    await expect(dialog.getByLabel('Effort').locator('option:checked')).toHaveText('Harness default')
    await dialog.getByLabel('Effort').selectOption({ label: 'medium' })
    await dialog.getByRole('combobox', { name: 'Agent' }).selectOption({ label: 'Codex (not signed in)' })
    await expect(dialog.getByLabel('Effort')).toHaveValue('')
  })

  test('the Pull requests page has an Effort dropdown for new sessions and review guides', async ({ page }) => {
    await page.getByRole('button', { name: 'Pull requests' }).click()
    const effort = page.getByRole('main').getByLabel('Effort')
    await expect(effort).toBeVisible()
    await expect(effort.locator('option:checked')).toHaveText('Harness default')
    await effort.selectOption({ label: 'high' })
    await page.getByRole('main').getByLabel('Agent').selectOption({ label: 'Codex (not installed)' })
    await expect(effort).toHaveValue('')
  })
})
