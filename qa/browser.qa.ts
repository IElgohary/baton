import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { expect, test } from './app'
import type { Page } from '@playwright/test'

type Hit = { path: string; cookie: string }

/** A small site on 127.0.0.1 (random port). `hits` records every request so a test can see what the page received. */
async function startSite() {
  const hits: Hit[] = []
  const server = createServer((req: IncomingMessage, res) => {
    const path = (req.url ?? '/').split('?')[0]
    const cookie = req.headers.cookie ?? ''
    if (path !== '/favicon.ico') hits.push({ path, cookie })
    res.setHeader('content-type', 'text/html')
    if (path === '/') res.end('<title>Home page</title><h1>Welcome home</h1><a href="/second">Go to second</a>')
    else if (path === '/second') res.end('<title>Second page</title><h1>Second heading</h1>')
    else if (path === '/cookie') {
      res.setHeader('set-cookie', 'session=card-secret; Path=/; Max-Age=3600')
      res.end(`<title>Cookie page</title><h1>Cookies: ${cookie || 'none'}</h1>`)
    } else if (path === '/cookies') res.end(`<title>Cookie page</title><h1>Cookies: ${cookie || 'none'}</h1>`)
    else { res.statusCode = 404; res.end('nope') }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    base: `http://127.0.0.1:${port}`, port, hits,
    last: (path: string) => hits.filter((h) => h.path === path).at(-1),
    count: (path: string) => hits.filter((h) => h.path === path).length,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) })
  }
}

async function addCard(page: Page, title: string) {
  await page.getByRole('button', { name: '+ Add task' }).first().click()
  await page.getByPlaceholder('Task title').fill(title)
  await page.keyboard.press('Enter')
  await expect(page.getByText(title, { exact: true }).first()).toBeVisible()
}

async function openBrowser(page: Page, title: string) {
  await page.getByText(title, { exact: true }).first().click()
  const dialog = page.getByRole('dialog', { name: title })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('tab', { name: 'Browser' }).click()
  return dialog
}

async function closeDialog(page: Page) {
  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
}

/** Types an address and presses Enter. */
async function go(dialog: ReturnType<Page['getByRole']>, url: string) {
  const bar = dialog.getByLabel('Address')
  await bar.fill(url)
  await bar.press('Enter')
}

const tabNamed = (dialog: ReturnType<Page['getByRole']>, name: string | RegExp) =>
  dialog.getByRole('tablist', { name: 'Browser tabs' }).getByRole('tab', { name })

test('the Browser tab of a new card offers a new tab and the browser controls', async ({ page }) => {
  await addCard(page, 'Browse things')
  const dialog = await openBrowser(page, 'Browse things')
  await expect(dialog.getByRole('tabpanel', { name: 'Browser' })).toBeVisible()
  // Either an empty state with a new-tab control, or a first blank tab that already has the controls.
  const empty = dialog.getByRole('button', { name: 'New tab' })
  await expect(empty.first()).toBeVisible()
  await empty.first().click()
  await expect(dialog.getByRole('tablist', { name: 'Browser tabs' })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Back' })).toBeDisabled()
  await expect(dialog.getByRole('button', { name: 'Forward' })).toBeDisabled()
  await expect(dialog.getByRole('button', { name: 'Reload' })).toBeVisible()
  await expect(dialog.getByLabel('Address')).toBeVisible()
  await expect(dialog.getByLabel('Live page')).toBeVisible()
})

test('typing a URL in the address bar loads the page and names the tab after it', async ({ page }) => {
  const site = await startSite()
  try {
    await addCard(page, 'Loader')
    const dialog = await openBrowser(page, 'Loader')
    await dialog.getByRole('button', { name: 'New tab' }).first().click()
    await go(dialog, site.base + '/')
    await expect(tabNamed(dialog, 'Home page')).toBeVisible()
    await expect(dialog.getByLabel('Address')).toHaveValue(site.base + '/')
    expect(site.count('/')).toBeGreaterThan(0)
    await page.screenshot({ path: test.info().outputPath('loaded.png') })
    await test.info().attach('loaded page', { path: test.info().outputPath('loaded.png'), contentType: 'image/png' })
  } finally { await site.close() }
})

test('a bare localhost:<port> address gets http:// and loads', async ({ page }) => {
  const site = await startSite()
  try {
    await addCard(page, 'Bare host')
    const dialog = await openBrowser(page, 'Bare host')
    await dialog.getByRole('button', { name: 'New tab' }).first().click()
    await go(dialog, `localhost:${site.port}/second`)
    await expect(tabNamed(dialog, 'Second page')).toBeVisible()
    await expect(dialog.getByLabel('Address')).toHaveValue(`http://localhost:${site.port}/second`)
  } finally { await site.close() }
})

test('back, forward and reload work from the toolbar', async ({ page }) => {
  const site = await startSite()
  try {
    await addCard(page, 'History')
    const dialog = await openBrowser(page, 'History')
    await dialog.getByRole('button', { name: 'New tab' }).first().click()
    await go(dialog, site.base + '/')
    await expect(tabNamed(dialog, 'Home page')).toBeVisible()
    await go(dialog, site.base + '/second')
    await expect(tabNamed(dialog, 'Second page')).toBeVisible()

    await expect(dialog.getByRole('button', { name: 'Back' })).toBeEnabled()
    await dialog.getByRole('button', { name: 'Back' }).click()
    await expect(tabNamed(dialog, 'Home page')).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Forward' })).toBeEnabled()
    await dialog.getByRole('button', { name: 'Forward' }).click()
    await expect(tabNamed(dialog, 'Second page')).toBeVisible()

    const before = site.count('/second')
    await dialog.getByRole('button', { name: 'Reload' }).click()
    await expect.poll(() => site.count('/second')).toBeGreaterThan(before)
  } finally { await site.close() }
})

test('a second tab opens and closes, and the first tab keeps its page', async ({ page }) => {
  const site = await startSite()
  try {
    await addCard(page, 'Tabs')
    const dialog = await openBrowser(page, 'Tabs')
    await dialog.getByRole('button', { name: 'New tab' }).first().click()
    await go(dialog, site.base + '/')
    await expect(tabNamed(dialog, 'Home page')).toBeVisible()

    await dialog.getByRole('button', { name: 'New tab' }).click()
    await expect(dialog.getByRole('tablist', { name: 'Browser tabs' }).getByRole('tab')).toHaveCount(2)
    await go(dialog, site.base + '/second')
    await expect(tabNamed(dialog, 'Second page')).toBeVisible()

    await dialog.getByRole('button', { name: 'Close tab Second page' }).click()
    await expect(dialog.getByRole('tablist', { name: 'Browser tabs' }).getByRole('tab')).toHaveCount(1)
    await expect(tabNamed(dialog, 'Home page')).toBeVisible()
    await expect(dialog.getByLabel('Address')).toHaveValue(site.base + '/')
  } finally { await site.close() }
})

test('a file: address is refused with a visible error', async ({ page }) => {
  await addCard(page, 'Refuse')
  const dialog = await openBrowser(page, 'Refuse')
  await dialog.getByRole('button', { name: 'New tab' }).first().click()
  await go(dialog, 'file:///etc/hosts')
  await expect(page.getByText(/only http:, https: and about:blank/i)).toBeVisible()
  await expect(tabNamed(dialog, /hosts/)).toHaveCount(0)
})

test('cookies set in one card\'s browser are not seen by another card\'s browser', async ({ page }) => {
  const site = await startSite()
  try {
    await addCard(page, 'Card A')
    await addCard(page, 'Card B')

    const a = await openBrowser(page, 'Card A')
    await a.getByRole('button', { name: 'New tab' }).first().click()
    await go(a, site.base + '/cookie')
    await expect(tabNamed(a, 'Cookie page')).toBeVisible()
    await go(a, site.base + '/cookies')
    await expect.poll(() => site.last('/cookies')?.cookie).toContain('session=card-secret') // A keeps its own cookie
    await closeDialog(page)

    const b = await openBrowser(page, 'Card B')
    await b.getByRole('button', { name: 'New tab' }).first().click()
    const seen = site.count('/cookies')
    await go(b, site.base + '/cookies')
    await expect.poll(() => site.count('/cookies')).toBeGreaterThan(seen)
    expect(site.last('/cookies')?.cookie).toBe('')
  } finally { await site.close() }
})

test('Settings: "Let agents use Baton\'s browser" is on by default, can be turned off and stays off', async ({ page }) => {
  const box = () => page.getByLabel("Let agents use Baton's browser")
  await page.getByRole('button', { name: 'Settings' }).click()
  await expect(box()).toBeChecked()
  await box().uncheck()
  await expect(box()).not.toBeChecked()
  await page.getByRole('button', { name: 'Sample-repo' }).or(page.getByText('sample-repo').first()).first().click()
  await page.getByRole('button', { name: 'Settings' }).click()
  await expect(box()).not.toBeChecked()
  await box().check()
  await expect(box()).toBeChecked()
})

test('archiving a card leaves no trace of its cookie for a new card', async ({ page }) => {
  const site = await startSite()
  try {
    await addCard(page, 'Old card')
    const a = await openBrowser(page, 'Old card')
    await a.getByRole('button', { name: 'New tab' }).first().click()
    await go(a, site.base + '/cookie')
    await expect(tabNamed(a, 'Cookie page')).toBeVisible()
    await closeDialog(page)

    // Move the card to Done by dragging, then archive the Done column.
    // Fold the three agent columns away so Backlog and Done are both on screen, then drag the card across.
    for (let i = 0; i < 3; i++) await page.getByTitle('Collapse column').nth(1).click({ force: true })
    const card = page.getByText('Old card', { exact: true }).first()
    const from = (await card.boundingBox())!
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2)
    await page.mouse.down()
    await page.mouse.move(from.x + 40, from.y + 60, { steps: 5 })
    const done = page.getByTitle(/^Done: cards that enter/)
    await expect(done).toBeVisible()
    const to = (await done.boundingBox())!
    await page.mouse.move(to.x + 60, to.y + 100, { steps: 15 })
    await page.mouse.move(to.x + 60, to.y + 110, { steps: 5 })
    await page.mouse.up()
    // A card that has just entered Done is still being finished and is not archived until that ends: click until it is.
    await expect(async () => {
      await page.getByText('Archive all', { exact: true }).click()
      await expect(page.getByText(/Archived \(1\)/)).toBeVisible({ timeout: 1000 })
    }).toPass({ timeout: 20000 })

    await addCard(page, 'New card')
    const b = await openBrowser(page, 'New card')
    await b.getByRole('button', { name: 'New tab' }).first().click()
    const seen = site.count('/cookies')
    await go(b, site.base + '/cookies')
    await expect.poll(() => site.count('/cookies')).toBeGreaterThan(seen)
    expect(site.last('/cookies')?.cookie).toBe('')
  } finally { await site.close() }
})

// Not covered: restart persistence (qa/app.ts can't relaunch on the same data folder).
