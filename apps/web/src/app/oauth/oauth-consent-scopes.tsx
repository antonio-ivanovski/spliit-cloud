import {
  Database,
  HandCoins,
  LogIn,
  PencilLine,
  PiggyBank,
  PlusCircle,
  Receipt,
  ScanText,
  Trash,
  Upload,
  UserPlus,
} from 'lucide-react'

/**
 * How each scope is presented on the consent screen.
 *
 * Every scope the provider can issue has an entry. A scope with no entry is
 * treated as unknown and blocks approval outright, so a permission can never be
 * granted without being shown.
 */
const SCOPE_GRANTS = [
  {
    scope: 'spliit:groups:read',
    icon: Database,
    titleKey: 'groupsTitle',
    descriptionKey: 'groupsDescription',
  },
  {
    scope: 'spliit:groups:manage',
    icon: PencilLine,
    titleKey: 'groupsManageTitle',
    descriptionKey: 'groupsManageDescription',
  },
  {
    scope: 'spliit:groups:delete',
    icon: Trash,
    titleKey: 'groupsDeleteTitle',
    descriptionKey: 'groupsDeleteDescription',
  },
  {
    scope: 'spliit:expenses:read',
    icon: Receipt,
    titleKey: 'expensesReadTitle',
    descriptionKey: 'expensesReadDescription',
  },
  {
    scope: 'spliit:expenses:manage',
    icon: PencilLine,
    titleKey: 'expensesManageTitle',
    descriptionKey: 'expensesManageDescription',
  },
  {
    scope: 'spliit:expenses:delete',
    icon: Trash,
    titleKey: 'expensesDeleteTitle',
    descriptionKey: 'expensesDeleteDescription',
  },
  {
    scope: 'spliit:shared-expenses:read',
    icon: HandCoins,
    titleKey: 'sharedExpensesReadTitle',
    descriptionKey: 'sharedExpensesReadDescription',
  },
  {
    scope: 'spliit:shared-expenses:manage',
    icon: PencilLine,
    titleKey: 'sharedExpensesManageTitle',
    descriptionKey: 'sharedExpensesManageDescription',
  },
  {
    // Shared-expense deletion removes a separate friend-facing ledger record;
    // the copy must state that it is permanent and cannot be undone.
    scope: 'spliit:shared-expenses:delete',
    icon: Trash,
    titleKey: 'sharedExpensesDeleteTitle',
    descriptionKey: 'sharedExpensesDeleteDescription',
  },
  {
    scope: 'spliit:budgets:read',
    icon: PiggyBank,
    titleKey: 'budgetsReadTitle',
    descriptionKey: 'budgetsReadDescription',
  },
  {
    scope: 'spliit:budgets:manage',
    icon: PencilLine,
    titleKey: 'budgetsManageTitle',
    descriptionKey: 'budgetsManageDescription',
  },
  {
    scope: 'spliit:budgets:delete',
    icon: Trash,
    titleKey: 'budgetsDeleteTitle',
    descriptionKey: 'budgetsDeleteDescription',
  },
  {
    // Invite links let anyone holding them join: the copy must say that this
    // grants group access to other people, not only to the app.
    scope: 'spliit:invitations:manage',
    icon: UserPlus,
    titleKey: 'invitationsManageTitle',
    descriptionKey: 'invitationsManageDescription',
  },
  {
    scope: 'spliit:invitations:accept',
    icon: LogIn,
    titleKey: 'invitationsAcceptTitle',
    descriptionKey: 'invitationsAcceptDescription',
  },
  {
    scope: 'spliit:uploads:write',
    icon: Upload,
    titleKey: 'uploadsWriteTitle',
    descriptionKey: 'uploadsWriteDescription',
  },
  {
    // The app spends the account's own AI quota; the copy says so.
    scope: 'spliit:ai:scan',
    icon: ScanText,
    titleKey: 'aiScanTitle',
    descriptionKey: 'aiScanDescription',
  },
  {
    // Predates the direct-access scopes: creation goes through a preview and a
    // confirmation token, which is what the description promises.
    scope: 'spliit:expenses:write',
    icon: PlusCircle,
    titleKey: 'expensesTitle',
    descriptionKey: 'expensesDescription',
  },
] as const

type ScopeGrant = (typeof SCOPE_GRANTS)[number]

export const KNOWN_SCOPES: ReadonlySet<string> = new Set(
  SCOPE_GRANTS.map((grant) => grant.scope),
)

/** Carry no Spliit Cloud permission of their own; identity is always shown. */
export const OIDC_SCOPES: ReadonlySet<string> = new Set([
  'openid',
  'profile',
  'email',
  'offline_access',
])

/** The grants to render, in a stable order regardless of request order. */
export function describeScopes(
  requested: readonly string[],
): readonly ScopeGrant[] {
  const asked = new Set(requested)
  // Consent describes effective access, not only the literal scope strings.
  // Runtime scope implication lets manage/delete tokens read the same resource,
  // so make that inherited read access visible even when the client omitted the
  // corresponding read scope from its request.
  if (asked.has('spliit:groups:manage') || asked.has('spliit:groups:delete')) {
    asked.add('spliit:groups:read')
  }
  if (
    asked.has('spliit:expenses:manage') ||
    asked.has('spliit:expenses:delete')
  ) {
    asked.add('spliit:expenses:read')
  }
  if (
    asked.has('spliit:shared-expenses:manage') ||
    asked.has('spliit:shared-expenses:delete')
  ) {
    asked.add('spliit:shared-expenses:read')
  }
  if (
    asked.has('spliit:budgets:manage') ||
    asked.has('spliit:budgets:delete')
  ) {
    asked.add('spliit:budgets:read')
  }
  return SCOPE_GRANTS.filter((grant) => asked.has(grant.scope))
}
