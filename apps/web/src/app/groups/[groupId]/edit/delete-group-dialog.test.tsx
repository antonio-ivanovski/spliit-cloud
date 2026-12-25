import { afterEach, describe, expect, it, vi } from 'vitest'

import { DeleteGroupDialog } from '@/app/groups/[groupId]/edit/delete-group-dialog'
import { render, screen } from '@/test/test-utils'

function mockDesktopMediaQuery() {
  vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({
    matches: true,
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(() => false),
  }))
}

describe('DeleteGroupDialog', () => {
  afterEach(() => vi.restoreAllMocks())

  it('schedules deletion in seven days and explains debts, notifications, and exports', async () => {
    mockDesktopMediaQuery()
    const onConfirm = vi.fn()
    const { user } = render(
      <DeleteGroupDialog
        open
        groupName="Weekend trip"
        scheduling={false}
        showDebtWarning
        onOpenChange={vi.fn()}
        onConfirm={onConfirm}
      />,
    )

    expect(
      screen.getByRole('heading', {
        name: /schedule this group for deletion/i,
      }),
    ).toBeInTheDocument()
    expect(screen.getAllByText(/seven days/i).length).toBeGreaterThan(0)
    expect(screen.getByText(/outstanding debts/i)).toBeVisible()
    expect(screen.getByText(/notified/i)).toBeVisible()
    expect(screen.getByText(/export/i)).toBeVisible()

    const confirmButton = screen.getByRole('button', {
      name: /schedule deletion/i,
    })
    expect(confirmButton).toBeDisabled()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(
      screen.getByText(/to permanently delete the group/i),
    ).toHaveTextContent(
      'To permanently delete the group Weekend trip, type its name exactly as shown below.',
    )

    const input = screen.getByRole('textbox', { name: /enter the name/i })
    expect(input).toHaveAttribute('placeholder', 'Type “Weekend trip” here')
    await user.type(input, 'Weekend Trip')
    expect(confirmButton).toBeDisabled()
    await user.clear(input)
    await user.type(input, 'Weekend trip')
    expect(confirmButton).toBeEnabled()
    await user.click(confirmButton)

    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('uses friend-ledger copy and typed confirmation for a friend ledger', async () => {
    mockDesktopMediaQuery()
    const onConfirm = vi.fn()
    const { user } = render(
      <DeleteGroupDialog
        open
        groupName="Alice & Bob"
        isFriendLedger
        scheduling={false}
        showDebtWarning
        onOpenChange={vi.fn()}
        onConfirm={onConfirm}
      />,
    )

    expect(
      screen.getByRole('heading', {
        name: /schedule this friend ledger for deletion/i,
      }),
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        'Your friend ledger with Alice & Bob will become read-only and be permanently deleted in seven days. Either of you can cancel the deletion before then.',
      ),
    ).toBeVisible()
    expect(screen.getByText(/outstanding debts/i)).toBeVisible()
    expect(
      screen.getByText(/to permanently delete your friend ledger with/i),
    ).toHaveTextContent(
      'To permanently delete your friend ledger with Alice & Bob, type the name exactly as shown below.',
    )

    const confirmButton = screen.getByRole('button', {
      name: /schedule deletion/i,
    })
    expect(confirmButton).toBeDisabled()
    const input = screen.getByRole('textbox', { name: /enter the name/i })
    await user.type(input, 'Alice & Bob')
    expect(confirmButton).toBeEnabled()
    await user.click(confirmButton)
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('explains archival instead of permanent deletion for settled shared-history friend ledgers', async () => {
    mockDesktopMediaQuery()
    const onConfirm = vi.fn()
    const { user } = render(
      <DeleteGroupDialog
        open
        groupName="Alice & Bob"
        isFriendLedger
        archiveOnDelete
        scheduling={false}
        showDebtWarning={false}
        onOpenChange={vi.fn()}
        onConfirm={onConfirm}
      />,
    )

    expect(
      screen.getByRole('heading', {
        name: /schedule this friend ledger for archival/i,
      }),
    ).toBeInTheDocument()
    expect(
      screen.getByText(/archived instead of permanently deleted/i),
    ).toBeVisible()
    expect(
      screen.getByText('Nothing will be permanently deleted'),
    ).toBeVisible()
    expect(screen.getByText(/moves to Archived and keeps/i)).toBeVisible()
    expect(
      screen.queryByText(/permanently delete your friend ledger/i),
    ).not.toBeInTheDocument()
    expect(
      screen.getByText(
        'To schedule archival of your friend ledger with Alice & Bob, type the name exactly as shown below.',
      ),
    ).toBeVisible()

    const confirmButton = screen.getByRole('button', {
      name: /schedule archival/i,
    })
    expect(confirmButton).toBeDisabled()
    const input = screen.getByRole('textbox', { name: /enter the name/i })
    await user.type(input, 'Alice & Bob')
    expect(confirmButton).toBeEnabled()
    await user.click(confirmButton)
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })

  it('hides the outstanding-debt warning when group balances are settled', () => {
    mockDesktopMediaQuery()
    render(
      <DeleteGroupDialog
        open
        groupName="Weekend trip"
        scheduling={false}
        showDebtWarning={false}
        onOpenChange={vi.fn()}
        onConfirm={vi.fn()}
      />,
    )

    expect(screen.queryByText(/outstanding debts/i)).not.toBeInTheDocument()
    expect(screen.getByText(/notified/i)).toBeVisible()
  })
})
