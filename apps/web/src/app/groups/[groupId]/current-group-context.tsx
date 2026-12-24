import type { PropsWithChildren } from 'react'
import { createContext, useContext } from 'react'

import { isGroupDeletionScheduled } from '@/lib/group-deletion'
import {
  useOfflineWriteEligibility,
  useRevalidateVisiblePermissions,
} from '@/lib/offline/provider'
import type { AppRouterOutput } from '@spliit/api/router'

type Group = NonNullable<AppRouterOutput['groups']['get']['group']>
type CurrentMember = NonNullable<
  AppRouterOutput['groups']['get']['currentMember']
>
type CurrentInvitation = NonNullable<
  AppRouterOutput['groups']['get']['currentInvitation']
>
type LinkInviteState = NonNullable<
  AppRouterOutput['groups']['get']['linkInviteState']
>
type Viewer = AppRouterOutput['groups']['get']['viewer']

type GroupContext =
  | {
      isLoading: false
      groupId: string
      group: Group
      // Human-readable display name. For regular groups this is the
      // stored name; for FRIEND-typed groups this is resolved
      // server-side from the peer member's account name, a pending
      // invitation's temporary name, or the invitation email.
      displayName: string
      // Server-backed ledger participant id for the signed-in account in
      // this group. Replaces the localStorage "activeUser" selection.
      // Null for pending invitees who have not yet accepted.
      currentLedgerParticipantId: string | null
      // Server-backed membership snapshot for the signed-in account.
      // Used to gate owner/admin-only surfaces (e.g. member management).
      // Null for pending invitees who have not yet accepted.
      currentMember: CurrentMember | null
      // Set when the signed-in account is a pending invitee of this
      // group (the email matches and the invitation is PENDING). The
      // group header surfaces an Accept/Decline banner when this is
      // non-null. While a PENDING invitation is in place, the viewer
      // has read-only access — mutations are blocked on the server and
      // edit affordances are hidden in the UI.
      currentInvitation: CurrentInvitation | null
      // State of the URL-borne link-invite token, if any. Drives the
      // "already a member" / "no longer valid" banners when the token
      // resolves to a non-PENDING invitation. `null` when the URL has
      // no token (or it didn't match anything).
      linkInviteState: LinkInviteState | null
      viewer?: Viewer
      hasSavedView?: boolean
    }
  | {
      isLoading: true
      groupId: string
      group: undefined
      displayName: undefined
      currentLedgerParticipantId: undefined
      currentMember: undefined
      currentInvitation: undefined
      linkInviteState: undefined
      viewer?: undefined
      hasSavedView?: undefined
    }

const CurrentGroupContext = createContext<GroupContext | null>(null)

export const useCurrentGroup = () => {
  const context = useContext(CurrentGroupContext)
  if (!context)
    throw new Error(
      'Missing context. Should be called inside a CurrentGroupProvider.',
    )
  return context
}

/**
 * Like {@link useCurrentGroup} but returns `null` when the caller is not inside
 * a {@link CurrentGroupProvider}. Use this from hooks that may run outside the
 * group layout (e.g. page-level controls) without throwing.
 */
export const useCurrentGroupOrNull = () => useContext(CurrentGroupContext)

/**
 * True for every group state/access source that must not expose mutations:
 * read-only viewers (pending invitees, public links) and active members while a
 * seven-day group deletion is pending. Pending deletion keeps the viewer as an
 * active MEMBER on the server, so it is gated independently from `access`.
 */
// react-doctor-disable-next-line react-doctor/only-export-components -- hook export (use[A-Z]) allowed per rule docs
export function useIsReadOnlyGroupViewer() {
  const { group, viewer, currentInvitation } = useCurrentGroup()
  if (isGroupDeletionScheduled(group)) return true
  return viewer ? viewer.access === 'READ_ONLY' : currentInvitation != null
}

/**
 * Independent connection read-only state. This is NOT a fabricated
 * `PENDING_INVITATION` access: server authorization
 * (`useIsReadOnlyGroupViewer`
 *
 * - Per-expense `permissions`) stays unchanged. Effective actions are the
 *   intersection of server permission and connectivity/session eligibility
 *   (verified session + reachable transport + refetched visible permissions).
 *   Browse/filter/expand/close/back/copy plain text remain usable while this is
 *   true; create/edit/delete/archive/settle/invite/comment/import/AI/export and
 *   sharing/generating authenticated links require `false`.
 */
// react-doctor-disable-next-line react-doctor/only-export-components -- hook export (use[A-Z]) allowed per rule docs
export function useIsConnectionReadOnly() {
  const { eligible } = useOfflineWriteEligibility()
  return !eligible
}

/**
 * Effective group write eligibility: server access allows writes AND the
 * connection/session layer allows writes AND visible permission revalidation is
 * not pending. Callers must still refetch the visible screen's
 * permission/version after reconnect before enabling actions (see
 * `useRevalidateVisiblePermissions`); unrelated downloads never unblock this.
 * Server remains authoritative: a READ_ONLY viewer never becomes writable via
 * reconnect alone.
 */
// react-doctor-disable-next-line react-doctor/only-export-components -- hook export (use[A-Z]) allowed per rule docs
export function useGroupWriteEligibility(): {
  canWrite: boolean
  serverReadOnly: boolean
  connectionReadOnly: boolean
  isRevalidating: boolean
} {
  const serverReadOnly = useIsReadOnlyGroupViewer()
  const connectionReadOnly = useIsConnectionReadOnly()
  const { isRevalidating } = useRevalidateVisiblePermissions()
  return {
    canWrite: !serverReadOnly && !connectionReadOnly && !isRevalidating,
    serverReadOnly,
    connectionReadOnly,
    isRevalidating,
  }
}

export const CurrentGroupProvider = ({
  children,
  ...props
}: PropsWithChildren<GroupContext>) => {
  return (
    <CurrentGroupContext.Provider value={props}>
      {children}
    </CurrentGroupContext.Provider>
  )
}
