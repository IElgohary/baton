import { expect, test } from './app'

test('clicking outside an open card closes its panel and keeps the edited title', async ({ page }) => {
  await page.getByRole('button', { name: '+ Add task' }).first().click()
  await page.getByPlaceholder('Task title').fill('Write the changelog')
  await page.keyboard.press('Enter')
  await page.getByText('Write the changelog').click()

  const panel = page.getByRole('dialog', { name: 'Write the changelog' })
  await expect(panel).toBeVisible()
  await panel.getByLabel('Title').fill('Write the release notes')

  await page.mouse.click(700, 850) // empty board space below the columns
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.getByText('Write the release notes')).toBeVisible()
})
