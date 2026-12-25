import { expect, test, type Page } from '@playwright/test'

import { dismissUpdatesModal, submitProfileName } from './helpers/auth'
import { TEST_PASSWORD, uniqueEmail, uniqueId } from './helpers/data'
import { waitForEmailLink } from './maildev'

const USD = 'US Dollar (USD)'
const EUR = 'Euro (EUR)'

async function signUpWithPassword(page: Page, name: string): Promise<void> {
  const email = uniqueEmail()
  await page.goto('/')
  await page.getByRole('button', { name: 'Create an account' }).click()
  await page.getByRole('tab', { name: 'Password' }).click()
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password', { exact: true }).fill(TEST_PASSWORD)
  await page.getByLabel('Confirm password').fill(TEST_PASSWORD)
  await page.getByRole('button', { name: 'Sign up with password' }).click()
  await expect(
    page.getByText('Check your inbox to verify your account.'),
  ).toBeVisible()

  await page.goto(await waitForEmailLink(email, '/auth/verify-email'))
  await submitProfileName(page, name)
  await dismissUpdatesModal(page)
  await expect(
    page.getByRole('button', { name: 'Continue anonymously' }),
  ).toBeHidden()
}

async function createPendingFriend(page: Page, email: string) {
  const trigger = page.getByRole('button', {
    name: /^(Add friend|Create a friend ledger)$/,
  })
  await trigger.click()
  await expect(page).toHaveURL(/\/friends\/create/)
  await page.getByRole('tab', { name: 'Email' }).click()
  await page.getByLabel("Friend's email").fill(email)

  const currency = page.getByRole('combobox', { name: 'Currency' })
  await expect(currency).toBeVisible()
  await currency.click()
  await page.getByRole('option', { name: /US Dollar \(USD\)/ }).click()
  await expect(currency).toContainText(USD)

  await page
    .getByRole('button', { name: 'Track expenses with a friend' })
    .click()
  await expect(page).toHaveURL('/shared-expenses/new')

  const checkbox = page.getByRole('checkbox', { name: email })
  await expect(checkbox).toBeVisible()
  const row = page.locator('li').filter({ hasText: email }).first()
  await expect(row.getByText('Invited')).toBeVisible()
  const label = page
    .locator('label[for^="shared-friend-"]')
    .filter({ hasText: email })
    .first()
  const inputId = await label.getAttribute('for')
  expect(inputId).toMatch(/^shared-friend-/)
  return inputId!.slice('shared-friend-'.length)
}

test('universal shared-expense entry routes one friend natively and splits several friends', async ({
  page,
}) => {
  const accountName = uniqueId('Shared account')
  const firstFriendEmail = uniqueEmail()
  const secondFriendEmail = uniqueEmail()
  let firstFriendGroupId = ''

  await test.step('sign in with an account and create two pending friends', async () => {
    await signUpWithPassword(page, accountName)

    await page.goto('/')
    await page.getByTestId('create-shared-expense-card').click()
    await expect(page).toHaveURL('/shared-expenses/new')
    await expect(
      page.getByRole('button', { name: 'Create a friend ledger' }),
    ).toBeVisible()

    firstFriendGroupId = await createPendingFriend(page, firstFriendEmail)
    const secondFriendGroupId = await createPendingFriend(
      page,
      secondFriendEmail,
    )
    expect(firstFriendGroupId).not.toBe(secondFriendGroupId)
  })

  await test.step('selecting one pending friend opens their native ledger form', async () => {
    const firstCheckbox = page.getByRole('checkbox', {
      name: firstFriendEmail,
    })
    await firstCheckbox.click()
    await expect(firstCheckbox).toBeChecked()
    await expect(page.getByText('Selected friends: 1')).toBeVisible()
    await expect(
      page.getByText(
        `This expense will be recorded directly in your friend ledger with ${firstFriendEmail}.`,
      ),
    ).toBeVisible()
    await expect(
      page.getByRole('combobox', { name: 'Expense currency' }),
    ).toBeHidden()

    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page).toHaveURL(
      (url) => url.pathname === `/groups/${firstFriendGroupId}/expenses/create`,
    )
    await expect(
      page.getByPlaceholder('Monday evening restaurant'),
    ).toBeVisible()
    await expect(page.getByLabel('Amount', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Create' })).toBeVisible()
  })

  await test.step('selecting multiple friends exercises currency choice and draft creation', async () => {
    await page.goto('/shared-expenses/new')
    const firstCheckbox = page.getByRole('checkbox', {
      name: firstFriendEmail,
    })
    const secondCheckbox = page.getByRole('checkbox', {
      name: secondFriendEmail,
    })
    await expect(firstCheckbox).toBeChecked()
    await secondCheckbox.click()
    await expect(secondCheckbox).toBeChecked()
    await expect(page.getByText('Selected friends: 2')).toBeVisible()

    const currency = page.getByRole('combobox', { name: 'Expense currency' })
    await expect(currency).toContainText(USD)
    await currency.click()
    await page.getByRole('option', { name: /Euro \(EUR\)/ }).click()
    await expect(currency).toContainText(EUR)

    await page.reload()
    await expect(
      page.getByRole('checkbox', { name: firstFriendEmail }),
    ).toBeChecked()
    await expect(
      page.getByRole('checkbox', { name: secondFriendEmail }),
    ).toBeChecked()
    const reloadedCurrency = page.getByRole('combobox', {
      name: 'Expense currency',
    })
    await expect(reloadedCurrency).toContainText(EUR)

    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page).toHaveURL(/\/shared-expenses\/[^/]+\/edit/)
    await expect(
      page.getByPlaceholder('Monday evening restaurant'),
    ).toBeVisible()
    await expect(
      page.getByRole('button', { name: 'EUR', exact: true }),
    ).toBeVisible()

    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(page).toHaveURL('/shared-expenses/new')
  })

  await test.step('save the shared expense and verify detail and activity timeline', async () => {
    const currency = page.getByRole('combobox', { name: 'Expense currency' })
    await expect(currency).toContainText(EUR)
    await currency.click()
    await page.getByRole('option', { name: /US Dollar \(USD\)/ }).click()
    await expect(currency).toContainText(USD)

    await page.getByRole('button', { name: 'Continue' }).click()
    await expect(page).toHaveURL(/\/shared-expenses\/[^/]+\/edit/)
    const sharedExpenseId = new URL(page.url()).pathname.split('/')[2]

    const title = uniqueId('Shared dinner')
    await expect(
      page.getByPlaceholder('Monday evening restaurant'),
    ).toBeVisible()
    await page.getByPlaceholder('Monday evening restaurant').fill(title)
    await page.getByLabel('Amount', { exact: true }).fill('42.5')

    const createButton = page.getByRole('button', {
      name: 'Create',
      exact: true,
    })
    await expect(createButton).toBeEnabled()
    await createButton.click()

    await expect(page).toHaveURL(
      (url) => url.pathname === `/shared-expenses/${sharedExpenseId}`,
    )
    await expect(page.getByText(title).first()).toBeVisible()
    await expect(page.getByText(/42[.,]50/).first()).toBeVisible()

    const activity = page.getByTestId('shared-expense-activity')
    await expect(activity).toBeVisible()
    await expect(
      activity.getByRole('heading', { name: 'Activity' }),
    ).toBeVisible()
    await expect(
      activity.getByText(`${accountName} created expense ${title}`),
    ).toBeVisible()
  })
})
