import type { Page } from '@playwright/test'
import { expect, test } from './app'

const epicName = 'Checkout routing'

async function addQAWorkflow(page: Page) {
  await page.getByRole('button', { name: '+ Add workflow' }).click()
  const dialog = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Add workflow' }) })
  await dialog.getByRole('button', { name: /^QA / }).click()
  await dialog.getByRole('checkbox', { name: /AGENTS.md/ }).uncheck()
  await dialog.getByRole('button', { name: 'Add workflow', exact: true }).click()
  await expect(page.getByRole('button', { name: 'QA', exact: true })).toBeVisible()
}

async function createEpic(page: Page) {
  // The sidebar has separate, unlabeled + buttons for boards and epics, in that order.
  await page.getByRole('complementary').getByRole('button', { name: '+', exact: true }).last().click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('textbox', { name: 'Title' }).fill(epicName)
  await dialog.getByRole('textbox', { name: 'Description' }).fill('Implement checkout and cover it in a browser.')
  await dialog.getByRole('button', { name: 'Save' }).click()
  await expect(page.getByRole('button', { name: `${epicName} 0/0` })).toBeVisible()
  await expect(dialog).toBeHidden()
}

async function openEpic(page: Page) {
  await page.getByRole('button', { name: /^Checkout routing / }).locator('..')
    .getByRole('button', { name: '✎' }).click()
  return page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: `Epic: ${epicName}` }) })
}

async function openCard(page: Page, title: string) {
  await page.getByRole('main').getByText(title, { exact: true }).click()
  return page.getByRole('dialog', { name: title, exact: true })
}

async function deleteColumn(page: Page, name: string) {
  await page.getByRole('main').getByRole('button', { name: new RegExp(`^${name} 0 `) })
    .getByRole('button', { name: '⚙' }).click()
  const dialog = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: `Column: ${name}` }) })
  page.once('dialog', (prompt) => prompt.accept())
  await dialog.getByRole('button', { name: 'Delete column' }).click()
  await expect(dialog).toBeHidden()
}

test('mixed draft queues QA at its entry and creates a separate Verify card with both blockers', async ({ page, saveDraft }) => {
  await addQAWorkflow(page)
  await createEpic(page)
  await saveDraft(epicName, [
    { title: 'Implement checkout', workflow: 'Default' },
    { title: 'Browser coverage', workflow: 'QA', blockedBy: [0] }
  ])

  const draft = await openEpic(page)
  await expect(draft.getByRole('combobox', { name: 'Task 1 workflow' }).locator('option:checked')).toHaveText('Default → Plan')
  await expect(draft.getByRole('combobox', { name: 'Task 2 workflow' }).locator('option:checked')).toHaveText('QA → Write tests')
  await expect(draft.getByRole('checkbox', { name: '1. Implement checkout' })).toBeChecked()
  await draft.getByRole('combobox', { name: 'Workflow', exact: true }).selectOption({ label: 'QA' })
  await draft.getByRole('checkbox', { name: '+ verify card' }).check()
  await draft.getByRole('button', { name: 'Create 2 tasks' }).click()
  await expect(draft.getByText('Proposed tasks (2)')).toBeHidden()
  await draft.getByRole('button', { name: 'Close' }).click()

  await expect(page.getByRole('button', { name: /^Implement checkout Default #/ })).toBeVisible()
  const implementation = await openCard(page, 'Implement checkout')
  await expect(implementation).toMatchAriaSnapshot(`- text: /#\\d+ Plan/`)
  await implementation.getByRole('button', { name: 'Close' }).click()

  await expect(page.getByRole('button', { name: /^Browser coverage QA #.*Queued.*auto-start/ })).toBeVisible()
  const qa = await openCard(page, 'Browser coverage')
  await expect(qa).toMatchAriaSnapshot(`- text: /#\\d+ Write tests/`)
  await qa.getByRole('tab', { name: 'Activity' }).click()
  await expect(qa.getByText(/No sessions yet/)).toBeVisible()
  await qa.getByRole('tab', { name: 'Overview' }).click()
  await expect(qa.getByRole('tabpanel').getByText(/🔒 #\d+ Implement checkout/)).toBeVisible()
  await qa.getByRole('button', { name: 'Close' }).click()

  const verify = await openCard(page, `Verify: ${epicName}`)
  await expect(verify).toMatchAriaSnapshot(`- text: /#\\d+ Ad-hoc/`)
  await verify.getByRole('tab', { name: 'Overview' }).click()
  const blockers = verify.getByRole('tabpanel')
  await expect(blockers.getByText(/🔒 #\d+ Implement checkout/)).toBeVisible()
  await expect(blockers.getByText(/🔒 #\d+ Browser coverage/)).toBeVisible()
  await verify.getByRole('button', { name: 'Close' }).click()

  await page.getByRole('button', { name: 'Default', exact: true }).click()
  for (const name of ['Backlog', 'Build', 'Review', 'Ad-hoc']) {
    await page.getByRole('main').getByRole('button', { name: new RegExp(`^${name} \\d`) })
      .getByRole('button', { name: '‹' }).click()
  }
  const source = page.getByRole('button', { name: /^Implement checkout Default #/ })
  const destination = page.getByRole('button', { name: /^Done 0 ✓/ })
  const from = await source.boundingBox()
  const to = await destination.boundingBox()
  if (!from || !to) throw new Error('The implementation card and Done column must be visible to drag')
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
  await page.mouse.down()
  await page.mouse.move(to.x + to.width / 2, to.y + to.height, { steps: 16 })
  await page.mouse.up()
  await expect(page.getByRole('button', { name: /^Done 1 ✓/ })).toBeVisible()

  await expect(page.getByRole('button', { name: `${epicName} 1/3` })).toBeVisible()
  await page.reload()
  await expect(page.getByRole('button', { name: /^Browser coverage QA #/ })).toBeVisible()
  const released = await openCard(page, 'Browser coverage')
  // The restricted fixture reaches a launch attempt in the entry column. There is no installed agent to run it.
  await expect(released.getByRole('button', { name: /Run Write tests again/ })).toBeVisible()
  await expect(released.getByRole('tab', { name: /^Activity\s*1$/ })).toBeVisible()

})

test('changed and reset choices use their current workflow entries at approval', async ({ page, saveDraft }) => {
  await addQAWorkflow(page)
  await createEpic(page)
  await saveDraft(epicName, [
    { title: 'Checkout browser scenarios', workflow: 'Default' },
    { title: 'Checkout implementation', workflow: 'QA' }
  ])

  await page.getByRole('button', { name: 'QA', exact: true }).click()
  await deleteColumn(page, 'Write tests')
  await expect(page.getByRole('button', { name: /^Run & report 0 ▸ entry/ })).toBeVisible()
  await page.getByRole('button', { name: 'All lanes' }).click()

  const draft = await openEpic(page)
  await draft.getByRole('combobox', { name: 'Task 1 workflow' }).selectOption({ label: 'QA → Run & report' })
  await draft.getByRole('combobox', { name: 'Task 2 workflow' }).selectOption({ label: 'Same as above (Default)' })
  await draft.getByRole('checkbox', { name: '+ verify card' }).uncheck()
  await draft.getByRole('button', { name: 'Create 2 tasks' }).click()
  await expect(draft.getByText('Proposed tasks (2)')).toBeHidden()
  await draft.getByRole('button', { name: 'Close' }).click()

  await expect(page.getByRole('button', { name: /^Checkout browser scenarios QA #/ })).toBeVisible()
  const qa = await openCard(page, 'Checkout browser scenarios')
  await expect(qa).toMatchAriaSnapshot(`- text: /#\\d+ Run & report/`)
  await qa.getByRole('button', { name: 'Close' }).click()
  await expect(page.getByRole('button', { name: /^Checkout implementation Default #/ })).toBeVisible()
  const implementation = await openCard(page, 'Checkout implementation')
  await expect(implementation).toMatchAriaSnapshot(`- text: /#\\d+ Plan/`)
  await expect(page.getByRole('main').getByText(`Verify: ${epicName}`, { exact: true })).toHaveCount(0)
})

test('legacy draft on a single-workflow board goes to Backlog', async ({ page, saveDraft }) => {
  await createEpic(page)
  await saveDraft(epicName, [{ title: 'Legacy checkout ticket' }])

  const draft = await openEpic(page)
  await expect(draft.getByRole('combobox', { name: 'Task 1 workflow' })).toHaveCount(0)
  await expect(draft.getByRole('checkbox', { name: '+ verify card' })).not.toBeChecked()
  await draft.getByRole('button', { name: 'Create 1 task' }).click()
  await expect(draft.getByText('Proposed tasks (1)')).toBeHidden()
  await draft.getByRole('button', { name: 'Close' }).click()

  const card = await openCard(page, 'Legacy checkout ticket')
  await expect(card).toMatchAriaSnapshot(`- text: /#\\d+ Backlog/`)
})

test('the epic can add a Verify card after approval and restore its missing Ad-hoc column', async ({ page, saveDraft }) => {
  await createEpic(page)
  await saveDraft(epicName, [{ title: 'Implement checkout' }])
  const epic = await openEpic(page)
  await epic.getByRole('checkbox', { name: '+ verify card' }).uncheck()
  await epic.getByRole('button', { name: 'Create 1 task' }).click()
  await expect(epic.getByText('Proposed tasks (1)')).toBeHidden()
  await epic.getByRole('button', { name: 'Close' }).click()
  await deleteColumn(page, 'Ad-hoc')

  await openEpic(page)
  const prompt = page.waitForEvent('dialog').then(async (dialog) => {
    const message = dialog.message()
    await dialog.accept()
    return message
  })
  await epic.getByRole('button', { name: 'Add verify card' }).click()
  expect(await prompt).toContain('Create one now?')
  await expect(page.getByRole('button', { name: `${epicName} 0/2` })).toBeVisible()
  await epic.getByRole('button', { name: 'Close' }).click()

  const verify = await openCard(page, `Verify: ${epicName}`)
  await expect(verify).toMatchAriaSnapshot(`- text: /#\\d+ Ad-hoc/`)
  await verify.getByRole('tab', { name: 'Overview' }).click()
  await expect(verify.getByRole('tabpanel').getByText(/🔒 #\d+ Implement checkout/)).toBeVisible()
})

test('an epic context card opens in Backlog and can enter a chosen workflow', async ({ page }) => {
  await addQAWorkflow(page)
  await createEpic(page)
  const epic = await openEpic(page)
  await epic.getByRole('button', { name: 'New card with epic context' }).click()
  const title = `Epic context: ${epicName}`
  const card = page.getByRole('dialog', { name: title, exact: true })
  await expect(card).toMatchAriaSnapshot(`- text: /#\\d+ Backlog/`)
  await expect(card.getByRole('combobox', { name: 'Epic' })).toHaveValue(/\d+/)
  await expect(card.getByRole('button', { name: 'Start session' })).toBeVisible()
  await card.getByRole('button', { name: 'Close' }).click()

  await page.getByRole('button', { name: 'QA', exact: true }).click()
  const source = page.getByRole('main').getByRole('button', { name: /^Epic context: Checkout routing/ })
  const destination = page.getByRole('main').getByRole('button', { name: /^Write tests 0 ▸ entry/ })
  const from = await source.boundingBox()
  const to = await destination.boundingBox()
  if (!from || !to) throw new Error('The Backlog card and QA entry must be visible to drag')
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
  await page.mouse.down()
  await page.mouse.move(to.x + to.width / 2, to.y + to.height, { steps: 16 })
  await page.mouse.up()
  await expect(page.getByRole('main').getByRole('button', { name: /^Write tests 1 ▸ entry/ })).toBeVisible()
  await page.reload()
  await openCard(page, title)
  await expect(card).toMatchAriaSnapshot(`- text: /#\\d+ Write tests/`)
})

test('legacy draft follows the reviewer’s draft-wide workflow', async ({ page, saveDraft }) => {
  await addQAWorkflow(page)
  await createEpic(page)
  await saveDraft(epicName, [{ title: 'Legacy browser ticket' }])

  const draft = await openEpic(page)
  await draft.getByRole('combobox', { name: 'Workflow', exact: true }).selectOption({ label: 'QA' })
  await expect(draft.getByRole('combobox', { name: 'Task 1 workflow' }).locator('option:checked')).toHaveText('Same as above (QA)')
  await draft.getByRole('checkbox', { name: '+ verify card' }).uncheck()
  await draft.getByRole('button', { name: 'Create 1 task' }).click()
  await expect(draft.getByText('Proposed tasks (1)')).toBeHidden()
  await draft.getByRole('button', { name: 'Close' }).click()

  await expect(page.getByRole('button', { name: /^Legacy browser ticket QA #/ })).toBeVisible()
  const card = await openCard(page, 'Legacy browser ticket')
  await expect(card).toMatchAriaSnapshot(`- text: /#\\d+ Write tests/`)
})

test('unknown proposals block creation until each is changed or reset', async ({ page, saveDraft }) => {
  await addQAWorkflow(page)
  await createEpic(page)
  await saveDraft(epicName, [
    { title: 'Implement checkout', workflow: 'Default' },
    { title: 'Unknown browser route', workflow: 'Browser tests' },
    { title: 'Unknown docs route', workflow: 'Docs' }
  ])

  const draft = await openEpic(page)
  const qaRoute = draft.getByRole('combobox', { name: 'Task 2 workflow' })
  const docsRoute = draft.getByRole('combobox', { name: 'Task 3 workflow' })
  const create = draft.getByRole('button', { name: 'Create 3 tasks' })
  await expect(qaRoute.locator('option:checked')).toHaveText('Unavailable: Browser tests')
  await expect(docsRoute.locator('option:checked')).toHaveText('Unavailable: Docs')
  await expect(draft.getByRole('alert')).toHaveCount(2)
  await expect(create).toBeDisabled()
  await expect(page.getByRole('main').getByText('Implement checkout', { exact: true })).toHaveCount(0)

  await qaRoute.selectOption({ label: 'QA → Write tests' })
  await expect(draft.getByRole('alert')).toHaveCount(1)
  await expect(create).toBeDisabled()
  await docsRoute.selectOption({ label: 'Same as above (Default)' })
  await expect(draft.getByRole('alert')).toHaveCount(0)
  await draft.getByRole('checkbox', { name: '+ verify card' }).uncheck()
  await create.click()
  await expect(draft.getByText('Proposed tasks (3)')).toBeHidden()
  await draft.getByRole('button', { name: 'Close' }).click()

  await expect(page.getByRole('button', { name: /^Implement checkout Default #/ })).toBeVisible()
  await expect(page.getByRole('button', { name: /^Unknown browser route QA #/ })).toBeVisible()
  await expect(page.getByRole('button', { name: /^Unknown docs route Default #/ })).toBeVisible()
})

test('removing a selected workflow leaves its saved choice recoverable', async ({ page, saveDraft }) => {
  await addQAWorkflow(page)
  await createEpic(page)
  await saveDraft(epicName, [{ title: 'Browser coverage', workflow: 'QA' }])

  await page.getByRole('button', { name: 'QA', exact: true }).click()
  await deleteColumn(page, 'Write tests')
  await deleteColumn(page, 'Run & report')
  await deleteColumn(page, 'QA review')
  await expect(page.getByRole('button', { name: 'QA', exact: true })).toHaveCount(0)

  const draft = await openEpic(page)
  await expect(draft.getByRole('combobox', { name: 'Task 1 workflow' }).locator('option:checked')).toHaveText(/^Unavailable:/)
  await expect(draft.getByRole('alert')).toContainText(/doesn't have this workflow/)
  const create = draft.getByRole('button', { name: 'Create 1 task' })
  await expect(create).toBeDisabled()
  await expect(page.getByRole('main').getByText('Browser coverage', { exact: true })).toHaveCount(0)
  await draft.getByRole('combobox', { name: 'Task 1 workflow' }).selectOption('')
  await draft.getByRole('checkbox', { name: '+ verify card' }).uncheck()
  await create.click()
  await expect(draft.getByText('Proposed tasks (1)')).toBeHidden()
  await draft.getByRole('button', { name: 'Close' }).click()

  const card = await openCard(page, 'Browser coverage')
  await expect(card).toMatchAriaSnapshot(`- text: /#\\d+ Backlog/`)
})
