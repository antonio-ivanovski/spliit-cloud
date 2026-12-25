import { beforeEach, describe, expect, it, vi } from 'vitest'

import { render, screen } from '@/test/test-utils'

const mocks = vi.hoisted(() => ({
  mockUseCurrentGroup: vi.fn(),
  mockUseIsReadOnlyGroupViewer: vi.fn(() => false),
  mockUseOnlineStatus: vi.fn(() => true),
  mockUseOfflineWithoutData: vi.fn(() => false),
  mockUseGroupWriteEligibility: vi.fn(() => ({
    canWrite: true,
    serverReadOnly: false,
    connectionReadOnly: false,
    isRevalidating: false,
  })),
  mockSplitPresetsList: vi.fn(),
  mockUseCurrentAccount: vi.fn((): { data: { id: string } | null } => ({
    data: null,
  })),
  mockGetDetailsUseQuery: vi.fn(() => ({
    data: null as null | {
      friendLedgerLifecycle?: {
        hasSharedHistory: boolean
        isSettled: boolean
      } | null
    },
    isLoading: false,
  })),
  mockUseDeleteGroupMutation: vi.fn(() => ({
    isPending: false,
    mutate: vi.fn(),
  })),
}))

vi.mock('@/app/groups/[groupId]/current-group-context', () => ({
  useCurrentGroup: mocks.mockUseCurrentGroup,
  useCurrentGroupOrNull: () => null,
  useIsReadOnlyGroupViewer: mocks.mockUseIsReadOnlyGroupViewer,
  useGroupWriteEligibility: mocks.mockUseGroupWriteEligibility,
}))

vi.mock('@/lib/use-online-status', () => ({
  useOnlineStatus: mocks.mockUseOnlineStatus,
  useOfflineWithoutData: mocks.mockUseOfflineWithoutData,
  useConnectivityStatus: () => 'online' as const,
  useServerUnreachableWithoutData: () => false,
}))

vi.mock('@/lib/use-current-account', () => ({
  useCurrentAccount: mocks.mockUseCurrentAccount,
}))

vi.mock('@/trpc/client', () => ({
  trpc: {
    features: {
      get: {
        useQuery: vi.fn(() => ({
          data: { enableBulkCategorize: false },
        })),
      },
    },
    groups: {
      getDetails: {
        useQuery: mocks.mockGetDetailsUseQuery,
      },
      splitPresets: {
        list: {
          useQuery: mocks.mockSplitPresetsList,
        },
        create: {
          useMutation: vi.fn(() => ({
            mutateAsync: vi.fn(),
            isPending: false,
          })),
        },
        update: {
          useMutation: vi.fn(() => ({
            mutateAsync: vi.fn(),
            isPending: false,
          })),
        },
        delete: {
          useMutation: vi.fn(() => ({
            mutateAsync: vi.fn(),
            isPending: false,
          })),
        },
        setGroupDefault: {
          useMutation: vi.fn(() => ({
            mutateAsync: vi.fn(),
            isPending: false,
          })),
        },
        setPersonalDefault: {
          useMutation: vi.fn(() => ({
            mutateAsync: vi.fn(),
            isPending: false,
          })),
        },
      },
      update: { useMutation: vi.fn(() => ({ mutateAsync: vi.fn() })) },
      archive: { useMutation: vi.fn(() => ({ mutateAsync: vi.fn() })) },
      delete: { useMutation: vi.fn(() => ({ mutateAsync: vi.fn() })) },
      balances: {
        list: { useQuery: vi.fn(() => ({ data: undefined })) },
      },
      reports: {
        bounds: {
          useQuery: vi.fn(() => ({ data: undefined })),
        },
      },
    },
    useUtils: () => ({
      groups: {
        invalidate: vi.fn(),
        splitPresets: { list: { invalidate: vi.fn() } },
      },
    }),
  },
}))

vi.mock('@/app/groups/[groupId]/edit/edit-group-mutations', () => ({
  useUpdateGroupMutation: vi.fn(() => ({ mutateAsync: vi.fn() })),
  useArchiveGroupMutation: vi.fn(() => ({ isPending: false, mutate: vi.fn() })),
  useDeleteGroupMutation: mocks.mockUseDeleteGroupMutation,
}))

vi.mock('@/components/group-form', () => ({
  GroupForm: (props: {
    isFriendLedger?: boolean
    hideNameField?: boolean
    readOnly?: boolean
    additionalSettings?: React.ReactNode
  }) => (
    <div
      data-testid="group-form"
      data-is-friend-ledger={String(props.isFriendLedger)}
      data-hide-name-field={String(props.hideNameField)}
      data-read-only={String(props.readOnly)}
      data-has-additional-settings={String(!!props.additionalSettings)}
    >
      {props.hideNameField ? null : <input aria-label="Group name" />}
      GroupForm
    </div>
  ),
}))

vi.mock('@tanstack/react-router', () => ({
  Link: ({ to, children }: { to: string; children: React.ReactNode }) => (
    <a href={to}>{children}</a>
  ),
}))

vi.mock('@/app/groups/[groupId]/use-group-access-search', () => ({
  useGroupAccessSearch: () => ({
    linkInviteToken: undefined,
    viewKey: undefined,
  }),
}))

vi.mock('@/lib/api-url', () => ({
  getApiBaseUrl: () => 'http://localhost:3001',
}))

vi.mock('@/components/force-archive-dialog', () => ({
  ForceArchiveDialog: () => null,
}))

vi.mock('@/app/groups/[groupId]/edit/delete-group-dialog', () => ({
  DeleteGroupDialog: (props: { archiveOnDelete?: boolean }) => (
    <div
      data-testid="delete-group-dialog"
      data-archive-on-delete={String(!!props.archiveOnDelete)}
    />
  ),
}))

vi.mock('@/app/groups/[groupId]/edit/group-view-link-card', () => ({
  PublicViewOnlyLinkSection: () => (
    <section data-testid="public-view-link-card">Public View-only link</section>
  ),
}))

import { EditGroup } from '@/app/groups/[groupId]/edit/edit-group'

function setFriendGroup() {
  mocks.mockUseCurrentGroup.mockReturnValue({
    isLoading: false,
    groupId: 'group-1',
    group: {
      id: 'group-1',
      name: 'fri-ledger-xyz',
      archived: false,
      currency: '€',
      currencyCode: 'EUR',
      groupType: 'FRIEND',
      friendPairKey: 'k1',
      participants: [
        {
          id: 'lp1',
          name: 'Alice',
          account: null,
          pending: false,
          unlinked: false,
        },
        {
          id: 'lp2',
          name: 'Bob',
          account: null,
          pending: false,
          unlinked: false,
        },
      ],
    },
    displayName: 'Alice & Bob',
    currentLedgerParticipantId: 'lp1',
    currentMember: { id: 'cm-1', role: 'ADMIN', status: 'ACTIVE' },
    currentInvitation: null,
    linkInviteState: null,
  })
}

describe('EditGroup', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.mockUseIsReadOnlyGroupViewer.mockReturnValue(false)
    mocks.mockUseOnlineStatus.mockReturnValue(true)
    mocks.mockUseOfflineWithoutData.mockReturnValue(false)
    mocks.mockUseCurrentAccount.mockReturnValue({ data: null })
    mocks.mockGetDetailsUseQuery.mockReturnValue({
      data: null,
      isLoading: false,
    })
    setFriendGroup()
    mocks.mockSplitPresetsList.mockReturnValue({
      data: {
        presets: [],
        canManageShared: true,
        canManagePersonal: true,
        groupDefaults: {
          paidByPresetId: null,
          paidForPresetId: null,
        },
        personalDefaults: {
          paidBy: { mode: 'INHERIT', presetId: null },
          paidFor: { mode: 'INHERIT', presetId: null },
        },
      },
      isLoading: false,
    })
  })

  it('does not render the archive section for FRIEND groups', () => {
    render(<EditGroup />)

    expect(screen.queryByText('Archive group')).not.toBeInTheDocument()
  })

  it('renders the delete section for FRIEND groups', () => {
    render(<EditGroup />)

    expect(
      screen.getByRole('heading', { name: 'Delete friend ledger' }),
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        'This friend ledger becomes read-only for seven days before permanent deletion. Either of you can cancel during that time.',
      ),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Delete friend ledger' }),
    ).toBeInTheDocument()
    expect(mocks.mockUseDeleteGroupMutation).toHaveBeenCalledWith({
      archiveOnDelete: false,
    })
  })

  it('shows the friend ledger archive affordance and transparent archival confirmation when settled shared history exists', () => {
    mocks.mockGetDetailsUseQuery.mockReturnValue({
      data: {
        friendLedgerLifecycle: {
          hasSharedHistory: true,
          isSettled: true,
        },
      },
      isLoading: false,
    })
    render(<EditGroup />)

    expect(
      screen.getByRole('heading', { name: 'Archive friend ledger' }),
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        'Archiving freezes this friend ledger without removing its shared-expense history or settlements. No new expenses can be added or modified, and you can unarchive it at any time.',
      ),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Archive friend ledger' }),
    ).toBeInTheDocument()
    expect(
      screen.getByText(
        'This friend ledger has settled shared-expense history. It becomes read-only for seven days and is then archived instead of permanently deleted, preserving its history and settlements. Either of you can cancel during that time.',
      ),
    ).toBeInTheDocument()
    expect(
      screen.queryByText(/before permanent deletion/i),
    ).not.toBeInTheDocument()
    expect(screen.getByTestId('delete-group-dialog')).toHaveAttribute(
      'data-archive-on-delete',
      'true',
    )
    expect(mocks.mockUseDeleteGroupMutation).toHaveBeenCalledWith({
      archiveOnDelete: true,
    })
  })

  it('shows an unarchive affordance for an archived eligible friend ledger', () => {
    const context = mocks.mockUseCurrentGroup()
    mocks.mockUseCurrentGroup.mockReturnValue({
      ...context,
      group: { ...context.group, archived: true },
    })
    mocks.mockGetDetailsUseQuery.mockReturnValue({
      data: {
        friendLedgerLifecycle: {
          hasSharedHistory: true,
          isSettled: true,
        },
      },
      isLoading: false,
    })
    render(<EditGroup />)

    expect(
      screen.getByRole('button', { name: 'Unarchive friend ledger' }),
    ).toBeInTheDocument()
  })

  it('keeps the friend archive affordance hidden while shared-history balances are unsettled', () => {
    mocks.mockGetDetailsUseQuery.mockReturnValue({
      data: {
        friendLedgerLifecycle: {
          hasSharedHistory: true,
          isSettled: false,
        },
      },
      isLoading: false,
    })
    render(<EditGroup />)

    expect(
      screen.queryByRole('heading', { name: 'Archive friend ledger' }),
    ).not.toBeInTheDocument()
    expect(
      screen.getByText(
        'This friend ledger becomes read-only for seven days before permanent deletion. Either of you can cancel during that time.',
      ),
    ).toBeInTheDocument()
    expect(screen.getByTestId('delete-group-dialog')).toHaveAttribute(
      'data-archive-on-delete',
      'false',
    )
  })

  it('hides the group name field for FRIEND groups', () => {
    render(<EditGroup />)

    expect(screen.queryByLabelText('Group name')).not.toBeInTheDocument()
    // Group form should still be rendered
    expect(screen.getByTestId('group-form')).toBeInTheDocument()
  })

  it('renders the settings card (GroupForm) for FRIEND groups', () => {
    render(<EditGroup />)

    expect(screen.getByTestId('group-form')).toBeInTheDocument()
    expect(screen.getByTestId('group-form')).toHaveAttribute(
      'data-is-friend-ledger',
      'true',
    )
  })

  it('keeps group settings as independent visible cards', () => {
    const { container } = render(<EditGroup />)

    expect(container.querySelector('.mobile-settings-sheet')).toBeNull()
    expect(screen.getByTestId('group-form')).toBeInTheDocument()
  })

  it('links signed-in accounts to tab customization in account settings', () => {
    mocks.mockUseCurrentAccount.mockReturnValue({ data: { id: 'acct-1' } })
    render(<EditGroup />)

    expect(
      screen.getByText(
        "Looking to reorder the tabs or hide the ones you don't use?",
      ),
    ).toBeInTheDocument()
    const link = screen.getByRole('link', {
      name: 'Customize tabs in your account settings',
    })
    expect(link).toHaveAttribute('href', '/account/settings')
  })

  it('hides the tab customization hint without a signed-in account', () => {
    render(<EditGroup />)

    expect(
      screen.queryByRole('link', {
        name: 'Customize tabs in your account settings',
      }),
    ).not.toBeInTheDocument()
  })

  // ── GROUP-type control tests (tasks 13.30, 13.31) ────────────────

  function setGroupGroup() {
    mocks.mockUseCurrentGroup.mockReturnValue({
      isLoading: false,
      groupId: 'group-2',
      group: {
        id: 'group-2',
        name: 'Regular Group',
        archived: false,
        currency: '$',
        currencyCode: 'USD',
        groupType: 'GROUP',
        friendPairKey: null,
        participants: [
          {
            id: 'lp1',
            name: 'Alice',
            account: null,
            pending: false,
            unlinked: false,
          },
        ],
      },
      displayName: 'Regular Group',
      currentLedgerParticipantId: 'lp1',
      currentMember: { id: 'cm-1', role: 'ADMIN', status: 'ACTIVE' },
      currentInvitation: null,
      linkInviteState: null,
    })
  }

  it('renders archive section for GROUP groups (opposite of FRIEND assertion)', () => {
    setGroupGroup()
    render(<EditGroup />)

    expect(
      screen.getByRole('heading', { name: 'Archive group' }),
    ).toBeInTheDocument()
  })

  it('renders delete section for GROUP groups (opposite of FRIEND assertion)', () => {
    setGroupGroup()
    render(<EditGroup />)

    expect(
      screen.getByRole('heading', { name: 'Delete group' }),
    ).toBeInTheDocument()
  })

  it('renders the group name field for GROUP groups', () => {
    setGroupGroup()
    render(<EditGroup />)

    expect(screen.getByLabelText('Group name')).toBeInTheDocument()
    expect(screen.getByTestId('group-form')).toHaveAttribute(
      'data-is-friend-ledger',
      'false',
    )
  })

  it('renders the Public View-only link card below Group information', () => {
    setGroupGroup()
    render(<EditGroup />)

    const groupForm = screen.getByTestId('group-form')
    const publicViewLink = screen.getByTestId('public-view-link-card')
    expect(
      groupForm.compareDocumentPosition(publicViewLink) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()
  })

  it('keeps Paid-by Evenly selected with one participant in the preset editor', async () => {
    setGroupGroup()
    const { user } = render(<EditGroup />)

    await user.click(screen.getByRole('button', { name: 'Create preset' }))
    await user.click(screen.getByRole('radio', { name: 'Paid by' }))
    const evenly = screen.getByRole('radio', {
      name: /Multiple payers.*Evenly/,
    })
    await user.click(evenly)

    expect(evenly).toBeChecked()
    expect(
      screen.getByRole('radio', { name: /Single payer/ }),
    ).not.toBeChecked()
  })

  it('uses pointer radio options and the expense share steppers in the preset editor', async () => {
    setGroupGroup()
    const { user } = render(<EditGroup />)

    await user.click(screen.getByRole('button', { name: 'Create preset' }))

    const paidFor = screen.getByRole('radio', { name: 'Paid for' })
    expect(paidFor).toHaveClass('cursor-pointer')

    const byShares = screen.getByRole('radio', { name: /By shares/ })
    expect(byShares).toHaveClass('cursor-pointer')
    await user.click(byShares)

    const shares = screen.getByRole('textbox', { name: 'Shares for Alice' })
    await user.clear(shares)
    await user.type(shares, '1.5')
    await user.click(
      screen.getByRole('button', { name: 'Increase shares for Alice' }),
    )
    expect(shares).toHaveValue('1.6')

    await user.click(
      screen.getByRole('button', { name: 'Decrease shares for Alice' }),
    )
    expect(shares).toHaveValue('1.5')
  })

  it('uses the full preset creator width as the scroll owner', async () => {
    setGroupGroup()
    const { user } = render(<EditGroup />)

    await user.click(screen.getByRole('button', { name: 'Create preset' }))

    const dialog = screen.getByRole('dialog')
    const scrollBody = dialog.querySelector<HTMLElement>('.overflow-y-auto')
    expect(dialog).toHaveClass('gap-0', 'overflow-hidden', 'p-0')
    expect(scrollBody).toHaveClass('w-full', 'px-0')
    expect(scrollBody).toContainElement(
      screen.getByRole('textbox', { name: 'Name' }),
    )
  })

  it('uses one feature icon and omits empty separators from a default preset menu', async () => {
    setGroupGroup()
    mocks.mockSplitPresetsList.mockReturnValue({
      data: {
        presets: [
          {
            id: 'preset-1',
            name: 'Everyone splits equally',
            scope: 'SHARED',
            ownerAccountId: null,
            target: 'PAID_FOR',
            splitMode: 'EVENLY',
            createdAt: new Date('2026-01-01T00:00:00.000Z'),
            updatedAt: new Date('2026-01-01T00:00:00.000Z'),
            participants: [{ participant: 'lp1', shares: 1 }],
          },
        ],
        canManageShared: true,
        canManagePersonal: true,
        groupDefaults: {
          paidByPresetId: null,
          paidForPresetId: 'preset-1',
        },
        personalDefaults: {
          paidBy: { mode: 'INHERIT', presetId: null },
          paidFor: { mode: 'PRESET', presetId: 'preset-1' },
        },
      },
      isLoading: false,
    })
    const { user, container } = render(<EditGroup />)

    expect(container.querySelectorAll('.lucide-chart-pie')).toHaveLength(1)
    expect(screen.getByText('Everyone splits equally')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Preset actions' }))

    expect(screen.queryByRole('separator')).not.toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Edit preset' })).toBeVisible()
    expect(
      screen.getByRole('menuitem', { name: 'Delete preset' }),
    ).toBeVisible()
  })

  // ── Export card visibility ─────────────────────────────────────────

  it('renders the export options card for admins', () => {
    render(<EditGroup />)

    expect(
      screen.getByRole('button', { name: 'Print / save PDF' }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Download CSV' }),
    ).toHaveAttribute(
      'href',
      'http://localhost:3001/groups/group-1/expenses/export/csv',
    )
    expect(
      screen.getByRole('button', { name: 'Download bundle' }),
    ).toHaveAttribute(
      'href',
      'http://localhost:3001/groups/group-1/export/bundle',
    )
  })

  it('renders the export options card for members', () => {
    mocks.mockUseCurrentGroup.mockReturnValue({
      isLoading: false,
      groupId: 'group-1',
      group: {
        id: 'group-1',
        name: 'fri-ledger-xyz',
        archived: false,
        currency: '€',
        currencyCode: 'EUR',
        groupType: 'FRIEND',
        friendPairKey: 'k1',
        participants: [],
      },
      displayName: 'Alice & Bob',
      currentLedgerParticipantId: 'lp1',
      currentMember: { id: 'cm-1', role: 'MEMBER', status: 'ACTIVE' },
      currentInvitation: null,
      linkInviteState: null,
    })
    render(<EditGroup />)

    expect(screen.getByTestId('group-form')).toBeInTheDocument()
    expect(
      screen.queryByRole('heading', { name: 'Group settings' }),
    ).not.toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Print / save PDF' }),
    ).toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: 'Download CSV' }),
    ).toBeInTheDocument()
  })

  it('keeps export available to active members while deletion is pending', () => {
    setGroupGroup()
    mocks.mockUseIsReadOnlyGroupViewer.mockReturnValue(true)
    const context = mocks.mockUseCurrentGroup()
    mocks.mockUseCurrentGroup.mockReturnValue({
      ...context,
      group: {
        ...context.group,
        scheduledDeletionAt: new Date('2027-01-01T12:00:00.000Z'),
      },
      currentMember: { id: 'cm-1', role: 'MEMBER', status: 'ACTIVE' },
    })
    render(<EditGroup />)

    expect(screen.getByTestId('group-form')).toHaveAttribute(
      'data-read-only',
      'true',
    )
    expect(
      screen.getByRole('button', { name: 'Download CSV' }),
    ).toBeInTheDocument()
  })

  it('hides lifecycle controls while deletion is pending for admins', () => {
    setGroupGroup()
    const context = mocks.mockUseCurrentGroup()
    mocks.mockUseCurrentGroup.mockReturnValue({
      ...context,
      group: {
        ...context.group,
        scheduledDeletionAt: new Date('2027-01-01T12:00:00.000Z'),
      },
    })
    render(<EditGroup />)

    expect(
      screen.queryByRole('heading', { name: 'Delete group' }),
    ).not.toBeInTheDocument()
    expect(
      screen.queryByRole('heading', { name: 'Archive group' }),
    ).not.toBeInTheDocument()
  })

  it('renders the regular Group information form read-only for invitees', () => {
    mocks.mockUseIsReadOnlyGroupViewer.mockReturnValue(true)
    mocks.mockUseCurrentGroup.mockReturnValue({
      isLoading: false,
      groupId: 'group-1',
      group: {
        id: 'group-1',
        name: 'Regular Group',
        information: 'Checkout is at 11am',
        archived: false,
        currency: '$',
        currencyCode: 'USD',
        groupType: 'GROUP',
        friendPairKey: null,
        participants: [],
      },
      displayName: 'Regular Group',
      currentLedgerParticipantId: null,
      currentMember: null,
      currentInvitation: { id: 'inv-1', role: 'MEMBER', type: 'EMAIL' },
      linkInviteState: null,
    })
    render(<EditGroup />)

    expect(screen.getByTestId('group-form')).toHaveAttribute(
      'data-read-only',
      'true',
    )
    expect(screen.getByTestId('group-form')).toHaveAttribute(
      'data-has-additional-settings',
      'false',
    )
    expect(
      screen.queryByRole('link', { name: 'Download CSV' }),
    ).not.toBeInTheDocument()
  })

  // ── Offline read-only ──────────────────────────────────────────

  it('renders a read-only summary offline from the downloaded snapshot', () => {
    setGroupGroup()
    mocks.mockUseOnlineStatus.mockReturnValue(false)
    mocks.mockUseOfflineWithoutData.mockReturnValue(true)
    render(<EditGroup />)

    expect(screen.getByText('Regular Group')).toBeInTheDocument()
    expect(screen.getByText('Reconnect to make changes')).toBeInTheDocument()
    expect(screen.queryByTestId('group-form')).not.toBeInTheDocument()
    expect(
      screen.queryByTestId('offline-needs-connection'),
    ).not.toBeInTheDocument()
  })

  it('shows the connection state offline without a downloaded snapshot', () => {
    mocks.mockUseCurrentGroup.mockReturnValue({
      isLoading: true,
      groupId: 'group-2',
      group: undefined,
      displayName: undefined,
      currentLedgerParticipantId: undefined,
      currentMember: undefined,
      currentInvitation: undefined,
      linkInviteState: undefined,
    })
    mocks.mockUseOnlineStatus.mockReturnValue(false)
    mocks.mockUseOfflineWithoutData.mockReturnValue(true)
    render(<EditGroup />)

    expect(screen.getByTestId('offline-needs-connection')).toBeInTheDocument()
    expect(screen.queryByTestId('group-form')).not.toBeInTheDocument()
  })

  // GroupTabs Members tab is tested in apps/web/src/tests/components/GroupTabs.test.tsx
})
