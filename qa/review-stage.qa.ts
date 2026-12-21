import { expect, test } from './app'

test('a custom workflow column keeps its Review stage setting after a reload', async ({ page }) => {
  await page.getByRole('button', { name: '+ Add workflow' }).click()
  const workflow = page.getByRole('dialog')
  await workflow.getByLabel('Workflow name').fill('Audit')
  await workflow.getByRole('button', { name: 'Add workflow', exact: true }).click()
  await page.getByRole('button', { name: 'Audit', exact: true }).click()

  const column = page.locator('section').filter({ has: page.getByRole('button', { name: /^Audit \d/ }) })
  const configure = column.getByTitle('Configure column')
  await configure.click()
  const settings = page.getByRole('dialog')
  const purpose = settings.getByLabel('Stage purpose')
  await expect(purpose).toHaveValue('')
  await purpose.selectOption({ label: 'Review stage' })
  await settings.getByRole('button', { name: 'Save', exact: true }).click()

  await page.reload()
  await expect(page.getByRole('button', { name: 'Audit', exact: true })).toBeVisible()
  if (!(await column.isVisible())) await page.getByRole('button', { name: 'Audit', exact: true }).click()
  await configure.click()
  await expect(purpose).toHaveValue('review')
  await purpose.selectOption({ label: 'PR review stage' })
  await settings.getByRole('button', { name: 'Save', exact: true }).click()
  await configure.click()
  await expect(purpose).toHaveValue('pr-review')
})
