import { LoaderCircle, Send, Trash } from 'lucide-react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'

import { AccountAvatar } from '@/components/account-avatar'
import { useSyncedAccountPreferences } from '@/components/account-preferences-sync'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useLocale } from '@/i18n/react'
import { detectDeviceTimeZone } from '@/lib/account-preferences'
import {
  isSharedExpenseAccessDeniedError,
  useOfflineSharedExpenseComments,
} from '@/lib/offline/read-hooks'
import { isOfflineWriteError } from '@/lib/offline/write-guard'
import { usePwaUpdateBlocker } from '@/lib/pwa-update-blockers'
import { useIdempotentCreate } from '@/lib/use-idempotent-create'
import { useOnlineStatus } from '@/lib/use-online-status'
import { formatZonedDate } from '@/lib/utils'
import { trpc } from '@/trpc/client'

const MAX_COMMENT_LENGTH = 500

type CommentItem = {
  id: string
  body: string
  createdAt: string | Date
  author: {
    accountId: string | null
    name: string
    image?: string | null
  }
  canDelete: boolean
}

/**
 * Read-only offline / live comments for canonical shared expenses. Mirrors the
 * group expense comments UI while using the shared-expense comment endpoints;
 * downloaded comment history renders without write controls while offline.
 */
export function SharedExpenseComments({
  sharedExpenseId,
  readOnly = false,
}: {
  sharedExpenseId: string
  readOnly?: boolean
}) {
  const locale = useLocale()
  const accountPreferences = useSyncedAccountPreferences()
  const accountTimeZone =
    accountPreferences?.timeZone ?? detectDeviceTimeZone() ?? 'UTC'
  const { t } = useTranslation(undefined, { keyPrefix: 'ExpensePreview' })
  const { t: tOffline } = useTranslation()
  const utils = trpc.useUtils()
  const isOnline = useOnlineStatus()
  const createAttempt = useIdempotentCreate()
  const [draft, setDraft] = useState('')
  usePwaUpdateBlocker(draft.length > 0, 'shared-expense-comment-draft')
  const [validationError, setValidationError] = useState<string | null>(null)
  const [deletingCommentId, setDeletingCommentId] = useState<string | null>(
    null,
  )

  const commentsQuery = trpc.sharedExpenses.comments.list.useQuery(
    { sharedExpenseId },
    { retry: false, enabled: isOnline },
  )
  const createMutation = trpc.sharedExpenses.comments.create.useMutation()
  const deleteMutation = trpc.sharedExpenses.comments.delete.useMutation()
  // Server denial wins over cached live comments and downloaded history.
  const accessDenied = isSharedExpenseAccessDeniedError(commentsQuery.error)
  // Offline read-only: downloaded shared-expense details carry the comment
  // history. Writes stay online-only and the downloaded list is used only
  // while the live list cannot run.
  const offlineComments = useOfflineSharedExpenseComments(sharedExpenseId)
  const downloadedComments = (offlineComments.data?.comments ?? null) as
    | CommentItem[]
    | null
  const useOfflineSource =
    !accessDenied && !isOnline && downloadedComments !== null

  const canComment = isOnline && !readOnly && !accessDenied

  const invalidateComments = async () => {
    await Promise.all([
      utils.sharedExpenses.comments.list.invalidate({ sharedExpenseId }),
      // Comments are part of the shared-expense activity timeline returned by
      // the detail query; refresh it so new/deleted comments appear/disappear.
      utils.sharedExpenses.get.invalidate({ sharedExpenseId }),
    ])
  }

  const handleCreate = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!isOnline) return
    const body = draft.trim()
    if (!body) {
      setValidationError(t('commentRequired'))
      return
    }
    if (body.length > MAX_COMMENT_LENGTH) {
      setValidationError(t('commentTooLong'))
      return
    }

    setValidationError(null)
    try {
      const result = await createAttempt.run((requestId) =>
        createMutation.mutateAsync({
          sharedExpenseId,
          requestId,
          body,
        }),
      )
      if (result === null) return
      setDraft('')
      await invalidateComments()
    } catch (error) {
      if (isOfflineWriteError(error)) return
    }
  }

  const handleDelete = async (commentId: string) => {
    if (!isOnline) return
    setDeletingCommentId(commentId)
    if (deleteMutation.isError) deleteMutation.reset()
    try {
      await deleteMutation.mutateAsync({ sharedExpenseId, commentId })
      await invalidateComments()
    } catch {
      // The mutation error is rendered below; the comment remains in the list.
    } finally {
      setDeletingCommentId(null)
    }
  }

  const queryData = accessDenied
    ? undefined
    : (commentsQuery.data as
        | { comments?: CommentItem[] }
        | CommentItem[]
        | undefined)
  const comments = accessDenied
    ? []
    : useOfflineSource
      ? (downloadedComments ?? [])
      : Array.isArray(queryData)
        ? queryData
        : (queryData?.comments ?? [])

  return (
    <section
      className="space-y-3 border-t pt-4"
      aria-labelledby="shared-expense-comments-title"
    >
      <h3
        id="shared-expense-comments-title"
        className="text-xs font-medium tracking-wide text-muted-foreground uppercase"
      >
        {t('commentsTitle')}
      </h3>

      {accessDenied ? (
        <p className="text-sm text-destructive" role="alert">
          {t('commentsError')}
        </p>
      ) : !isOnline && !useOfflineSource ? (
        <output className="block text-sm text-muted-foreground">
          {tOffline('OfflineReadOnly.reconnectToEdit')}
        </output>
      ) : commentsQuery.isLoading && !useOfflineSource ? (
        <p className="text-sm text-muted-foreground" aria-live="polite">
          {t('commentsLoading')}
        </p>
      ) : commentsQuery.error && !useOfflineSource ? (
        <div className="space-y-2" role="alert">
          <p className="text-sm text-destructive">{t('commentsError')}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void commentsQuery.refetch()}
          >
            {t('commentsRetry')}
          </Button>
        </div>
      ) : comments.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t('commentsEmpty')}</p>
      ) : (
        <ul className="space-y-3" aria-label={t('commentsTitle')}>
          {comments.map((comment) => (
            <li key={comment.id} className="flex gap-2">
              <AccountAvatar
                account={{
                  id: comment.author.accountId ?? `comment-${comment.id}`,
                  name: comment.author.name,
                  image: comment.author.image,
                }}
                size="sm"
                className="mt-0.5"
              />
              <div className="min-w-0 flex-1 rounded-lg bg-muted/40 px-3 py-2">
                <div className="flex items-start gap-2 text-xs">
                  <span className="min-w-0 flex-1 truncate font-medium">
                    {comment.author.name}
                  </span>
                  <time
                    dateTime={new Date(comment.createdAt).toISOString()}
                    className="shrink-0 text-muted-foreground"
                  >
                    {formatZonedDate(
                      new Date(comment.createdAt),
                      locale,
                      accountTimeZone,
                    )}
                  </time>
                  {!accessDenied &&
                    !readOnly &&
                    comment.canDelete &&
                    isOnline && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="-me-2 -mt-2 h-8 w-8 shrink-0 text-muted-foreground hover:text-destructive"
                        aria-label={t('commentDelete')}
                        disabled={deletingCommentId === comment.id}
                        onClick={() => void handleDelete(comment.id)}
                      >
                        <Trash className="h-3.5 w-3.5" aria-hidden="true" />
                      </Button>
                    )}
                </div>
                <p className="mt-1 text-sm break-words whitespace-pre-wrap">
                  {comment.body}
                </p>
              </div>
            </li>
          ))}
        </ul>
      )}

      {canComment && (
        <form className="space-y-2 pt-1" onSubmit={handleCreate}>
          <label htmlFor="shared-expense-comment-input" className="sr-only">
            {t('commentInputLabel')}
          </label>
          <div className="flex min-h-10 w-full overflow-hidden rounded-md border border-input bg-background transition-colors focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2">
            <Input
              id="shared-expense-comment-input"
              type="text"
              value={draft}
              onChange={(event) => {
                setDraft(event.target.value)
                if (validationError) setValidationError(null)
                if (createMutation.isError) createMutation.reset()
              }}
              placeholder={t('commentPlaceholder')}
              maxLength={MAX_COMMENT_LENGTH}
              enterKeyHint="send"
              aria-describedby={
                validationError ? 'shared-expense-comment-error' : undefined
              }
              aria-invalid={validationError ? true : undefined}
              disabled={createMutation.isPending}
              className="h-9 min-w-0 flex-1 rounded-none border-0 bg-transparent px-3 py-1.5 shadow-none focus-visible:ring-0 focus-visible:ring-offset-0"
            />
            <Button
              type="submit"
              variant="ghost"
              size="icon"
              className="m-0.5 h-8 w-8 shrink-0 rounded-sm"
              aria-label={
                createMutation.isPending
                  ? t('commentSubmitting')
                  : t('commentSend')
              }
              disabled={createMutation.isPending || draft.trim().length === 0}
            >
              {createMutation.isPending ? (
                <LoaderCircle
                  className="size-4 animate-spin"
                  aria-hidden="true"
                />
              ) : (
                <Send className="size-4" aria-hidden="true" />
              )}
            </Button>
          </div>
          {(validationError || createMutation.error) && (
            <p
              id="shared-expense-comment-error"
              className="text-xs text-destructive"
              role="alert"
            >
              {validationError ?? createMutation.error?.message}
            </p>
          )}
        </form>
      )}

      {!accessDenied && !isOnline && useOfflineSource && (
        <output className="block text-sm text-muted-foreground">
          {tOffline('OfflineReadOnly.reconnectToEdit')}
        </output>
      )}

      {deleteMutation.error && !isOfflineWriteError(deleteMutation.error) && (
        <p className="text-xs text-destructive" role="alert">
          {deleteMutation.error.message}
        </p>
      )}
    </section>
  )
}
