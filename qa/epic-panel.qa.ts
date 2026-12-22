import { expect, test } from './app'

test('an epic has Overview, Activity and Artifacts tabs, and a document added by hand stays on the epic', async ({ page }) => {
  await page.getByTitle('New epic').click()
  const epic = page.getByRole('dialog')
  await expect(epic).toBeVisible()
  for (const name of ['Overview', 'Activity', 'Artifacts']) await expect(epic.getByRole('tab', { name })).toBeVisible()

  await epic.getByRole('tab', { name: 'Artifacts' }).click()
  await expect(epic.getByText('No documents yet')).toBeVisible()
  await epic.getByRole('button', { name: '+ Add document' }).click()
  await epic.getByLabel('Document name').fill('ux-audit.md')
  await epic.getByLabel('Document content').fill('# Findings\n\nThe menu is too deep.')
  await epic.getByRole('button', { name: 'Save document' }).click()
  await expect(epic.getByText('ux-audit.md')).toBeVisible()

  // No chat yet: no message box until a brainstorm or breakdown has run.
  await epic.getByRole('tab', { name: 'Activity' }).click()
  await expect(epic.getByLabel('Message')).toHaveCount(0)
})
