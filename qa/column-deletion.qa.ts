import { expect, test } from './app'

test('deletes an empty workflow column after its card moves to Done', async ({ page }) => {
  await page.getByRole('button', { name: '+ Add workflow' }).click()
  const workflowForm = page.getByRole('dialog')
  await workflowForm.getByLabel('Workflow name').fill('Quick Task')
  await workflowForm.getByRole('button', { name: 'Add workflow', exact: true }).click()
  await page.getByRole('button', { name: 'Quick Task', exact: true }).click()

  const quickTask = page.locator('section').filter({ has: page.getByRole('button', { name: /^Quick Task \d/ }) })
  const done = page.locator('section').filter({ has: page.getByRole('button', { name: /^Done \d/ }) })
  await quickTask.getByRole('button', { name: '+ Add task' }).click()
  await quickTask.getByPlaceholder('Task title').fill('Finished quick ticket')
  await page.keyboard.press('Enter')
  const ticket = quickTask.getByText('Finished quick ticket')
  await ticket.hover()
  const destination = (await done.getByRole('button', { name: '+ Add task' }).boundingBox())!
  await page.mouse.down()
  await page.mouse.move(destination.x + destination.width / 2, destination.y + destination.height / 2, { steps: 12 })
  await page.mouse.up()
  await expect(done.getByText('Finished quick ticket')).toBeVisible()
  await expect(quickTask.getByText('Finished quick ticket')).toHaveCount(0)

  // The drag sensor briefly suppresses clicks after a drop.
  const settings = page.getByRole('heading', { name: 'Column: Quick Task' })
  await expect(async () => {
    await quickTask.getByTitle('Configure column').click({ timeout: 500 })
    await expect(settings).toBeVisible({ timeout: 500 })
  }).toPass({ timeout: 3_000 })
  const deleteColumn = page.getByRole('button', { name: 'Delete column' })
  await deleteColumn.click()
  const confirmation = page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: 'Delete column' }) })
  await expect(confirmation.getByText(/cards in other columns keep their history/)).toBeVisible()
  await confirmation.getByRole('button', { name: 'Cancel' }).click()
  await expect(quickTask).toBeVisible()
  await deleteColumn.click()
  await confirmation.getByRole('button', { name: 'Delete column' }).click()

  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByText('Quick Task', { exact: true })).toHaveCount(0)
  await expect(done.getByText('Finished quick ticket')).toBeVisible()
})
