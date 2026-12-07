import { test, expect } from '@playwright/test'

/**
 * A wine on either schedule opens its detail over the schedule, and
 * back closes it again without leaving the page.
 */

test.beforeEach(async ({ page }) => {
  await page.goto('/cellar')
  await page.getByText('Add Wine').first().click()
  await page.fill('input[name="producer"]', 'Link Estate')
  await page.fill('input[name="name"]', 'Link Cuvée')
  await page.fill('input[name="vintage"]', '2018')
  await page.fill('input[name="region"]', 'Burgundy')
  await page.fill('input[name="quantity"]', '6')
  await page.locator('button:has-text("Save Wine")').click()
  await expect(page.getByText('Link Cuvée').first()).toBeVisible()
})

for (const { path, heading } of [
  { path: '/deliveries', heading: 'Delivery Schedule' },
  { path: '/schedule', heading: 'Drinking Schedule' },
]) {
  test(`opens a wine from ${path} and back returns to it`, async ({ page }) => {
    await page.goto(path)
    await expect(page.getByText(heading).first()).toBeVisible()

    const link = page.getByRole('button', { name: 'Show details of Link Estate Link Cuvée' }).first()
    await expect(link).toBeVisible({ timeout: 15_000 })
    await link.click()

    // The cellar's own panel, with its actions
    const edit = page.locator('button:has-text("Edit")')
    await expect(edit.first()).toBeVisible()

    await page.goBack()
    await expect(edit).toHaveCount(0)
    await expect(page).toHaveURL(new RegExp(`${path}$`))
    await expect(page.getByText(heading).first()).toBeVisible()
  })
}
