import { zodResolver } from '@hookform/resolvers/zod'
import { getRouteApi, Link, useNavigate } from '@tanstack/react-router'
import { ArrowLeft } from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { useForm } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import type { z } from 'zod'

import { useSyncedAccountPreferences } from '@/components/account-preferences-sync'
import { CurrencySelector } from '@/components/currency-selector'
import { useMascotController } from '@/components/mascot/mascot-context'
import { SubmitButton } from '@/components/submit-button'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { Textarea } from '@/components/ui/textarea'
import { useToast } from '@/components/ui/use-toast'
import type { AccountPreferences } from '@/lib/account-preferences'
import { getCurrency, useCurrencies } from '@/lib/currency'
import { useDeploymentConfig } from '@/lib/deployment-config'
import { invalidateAccountGroupLists } from '@/lib/invalidate-account-groups'
import { usePwaUpdateBlocker } from '@/lib/pwa-update-blockers'
import { useIdempotentCreate } from '@/lib/use-idempotent-create'
import { trpc } from '@/trpc/client'
import { friendFormSchema, type FriendFormValues } from '@spliit/domain/schemas'

type CreateFriendResponse = {
  groupId: string
  existed?: boolean
  inviteUrl?: string
  invitationId?: string
}

type PeerTab = 'friends' | 'email' | 'link'
type FriendFormInput = z.input<typeof friendFormSchema>

function FriendOptionContent({
  name,
  email,
  badge,
}: {
  name: string
  email: string
  badge?: string
}) {
  return (
    <span className="flex items-center gap-2">
      <span>{name}</span>
      <span className="text-xs text-muted-foreground">{email}</span>
      {badge && <span className="text-xs text-muted-foreground">{badge}</span>}
    </span>
  )
}

const createFriendRoute = getRouteApi('/friends/create')

// react-doctor-disable-next-line react-doctor/no-giant-component -- cohesive form with tab-based peer selection, shared form state
export function CreateFriend() {
  const { t } = useTranslation(undefined, { keyPrefix: 'Friends' })
  const { t: tGroupForm } = useTranslation(undefined, {
    keyPrefix: 'GroupForm',
  })
  const { t: tCommon } = useTranslation(undefined, { keyPrefix: 'Header' })
  const navigate = useNavigate()
  const { returnTo } = createFriendRoute.useSearch()
  const returnToPicker = returnTo === '/shared-expenses/new'
  const utils = trpc.useUtils()
  const { toast } = useToast()
  const mascot = useMascotController()
  const [peerTab, setPeerTab] = useState<PeerTab>('friends')
  const deployment = useDeploymentConfig()
  const createAttempt = useIdempotentCreate()

  const friendsQuery = trpc.account.friends.useQuery()
  const accountPreferences =
    useSyncedAccountPreferences() as AccountPreferences | null
  const friends = friendsQuery.data?.friends ?? []
  const hasInvitableFriend = friends.length > 0
  const friendAccounts = friendsQuery.data?.friends
  const friendSelectItems = useMemo(
    () =>
      (friendAccounts ?? []).map((f) => ({
        value: f.accountId,
        label: f.name,
      })),
    [friendAccounts],
  )

  const { mutateAsync: createFriend } = trpc.friends.create.useMutation({
    onSuccess: () => {
      mascot.react('success')
      void invalidateAccountGroupLists(utils)
      void utils.account.friends.invalidate()
      void utils.sharedExpenses.friends.invalidate()
    },
    onError: () => {
      mascot.react('failure')
    },
  })

  const defaultCurrencyCode =
    accountPreferences?.defaultCurrencyCode ?? deployment.defaultCurrencyCode
  const defaultCurrency = getCurrency(defaultCurrencyCode) ?? {
    code: 'USD',
    symbol: '$',
    rounding: 0,
    decimal_digits: 2,
  }

  const form = useForm<FriendFormInput, unknown, FriendFormValues>({
    resolver: zodResolver(friendFormSchema),
    defaultValues: {
      peerAccountId: undefined,
      peerEmail: undefined,
      temporaryName: undefined,
      useLink: undefined,
      currency: defaultCurrency.symbol ?? '',
      currencyCode: defaultCurrency.code,
      information: '',
    },
  })

  usePwaUpdateBlocker(form.formState.isDirty, 'friend-form-edits')
  useEffect(() => {
    if (!accountPreferences) return
    const currencyCodeState = form.getFieldState('currencyCode')
    const currencyState = form.getFieldState('currency')
    if (
      accountPreferences.defaultCurrencyCode &&
      !currencyCodeState.isDirty &&
      !currencyCodeState.isTouched &&
      !currencyState.isDirty &&
      !currencyState.isTouched
    ) {
      const currency = getCurrency(accountPreferences.defaultCurrencyCode)
      if (currency) {
        form.setValue('currencyCode', currency.code)
        form.setValue('currency', currency.symbol)
      }
    }
  }, [accountPreferences, form])

  const currencies = useCurrencies(
    tGroupForm('CurrencyCodeField.customOption'),
    form.watch('currency') || undefined,
  )

  const handleSubmit = form.handleSubmit(async (values) => {
    const payload: FriendFormValues = {
      ...values,
      peerAccountId: peerTab === 'friends' ? values.peerAccountId : undefined,
      peerEmail: peerTab === 'email' ? values.peerEmail : undefined,
      useLink: peerTab === 'link' ? true : undefined,
      temporaryName:
        peerTab === 'email'
          ? values.peerEmail
          : peerTab === 'link'
            ? values.temporaryName
            : undefined,
    }

    let result: CreateFriendResponse
    try {
      const created = await createAttempt.run((requestId) =>
        createFriend({ friendFormValues: payload, requestId }),
      )
      if (created === null) return
      result = created as CreateFriendResponse
    } catch (error) {
      toast({
        description: error instanceof Error ? error.message : t('createError'),
        variant: 'destructive',
      })
      return
    }

    if (!result) return

    // Pending link invites still land on the ledger so the user can copy the
    // invite URL; other successful additions return to the shared picker.
    if (returnToPicker && !result.inviteUrl) {
      if (result.invitationId) {
        toast({ description: t('inviteSent'), variant: 'success' })
      }
      await navigate({ to: '/shared-expenses/new' })
      return
    }

    if (result.existed) {
      await navigate({
        to: '/groups/$groupId',
        params: { groupId: result.groupId },
      })
      return
    }

    if (result.inviteUrl) {
      await navigate({
        to: '/groups/$groupId',
        params: { groupId: result.groupId },
        search: { friendLinkInvite: result.inviteUrl },
      })
      return
    }

    if (result.invitationId) {
      toast({ description: t('inviteSent'), variant: 'success' })
      await navigate({
        to: '/groups/$groupId',
        params: { groupId: result.groupId },
      })
      return
    }

    await navigate({
      to: '/groups/$groupId/expenses',
      params: { groupId: result.groupId },
    })
  })

  function handleBack() {
    if (typeof window !== 'undefined' && window.history.length > 1) {
      window.history.back()
    } else {
      void navigate({
        to: returnToPicker ? '/shared-expenses/new' : '/',
        replace: true,
      })
    }
  }

  return (
    <>
      <h1 className="hidden items-center gap-2 text-2xl font-semibold sm:flex">
        <Button
          variant="ghost"
          size="icon"
          className="-ms-2"
          onClick={handleBack}
          title={tCommon('back')}
          aria-label={tCommon('back')}
        >
          <ArrowLeft className="h-5 w-5 rtl:rotate-180" />
        </Button>
        {t('title')}
      </h1>

      <Card>
        <CardHeader className="hidden sm:flex">
          <CardTitle>{t('title')}</CardTitle>
          <CardDescription>{t('linkHelp')}</CardDescription>
        </CardHeader>
        <CardContent className="p-4 sm:p-6">
          <Form {...form}>
            <form onSubmit={handleSubmit} className="flex flex-col gap-4">
              <Tabs
                value={peerTab}
                onValueChange={(value) => {
                  const nextTab = value as PeerTab
                  setPeerTab(nextTab)
                  form.setValue('peerAccountId', undefined, {
                    shouldDirty: true,
                  })
                  form.setValue('peerEmail', undefined, { shouldDirty: true })
                  form.setValue('temporaryName', undefined, {
                    shouldDirty: true,
                  })
                  form.setValue('useLink', nextTab === 'link' || undefined, {
                    shouldDirty: true,
                  })
                  form.clearErrors([
                    'peerAccountId',
                    'peerEmail',
                    'temporaryName',
                    'useLink',
                  ])
                }}
                className="flex flex-col gap-4"
              >
                <TabsList className="flex w-full justify-start overflow-x-auto sm:grid sm:grid-cols-3 sm:overflow-visible">
                  <TabsTrigger
                    value="friends"
                    className="min-w-[8rem] flex-1 sm:min-w-0"
                  >
                    {t('peerFriendsTab')}
                  </TabsTrigger>
                  <TabsTrigger
                    value="email"
                    className="min-w-[8rem] flex-1 sm:min-w-0"
                  >
                    {t('peerEmailTab')}
                  </TabsTrigger>
                  <TabsTrigger
                    value="link"
                    className="min-w-[8rem] flex-1 sm:min-w-0"
                  >
                    {t('peerLinkTab')}
                  </TabsTrigger>
                </TabsList>

                <TabsContent
                  value="friends"
                  className="mt-0 flex flex-col gap-3"
                >
                  {friendsQuery.isLoading ? (
                    <p className="text-sm text-muted-foreground">…</p>
                  ) : !hasInvitableFriend ? (
                    <p className="text-sm text-muted-foreground">
                      {t('friendsEmpty')}
                    </p>
                  ) : (
                    <FormField
                      control={form.control}
                      name="peerAccountId"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>{t('peerFriendsTab')}</FormLabel>
                          <Select
                            value={field.value ?? ''}
                            items={friendSelectItems}
                            onValueChange={(value) => {
                              field.onChange(value || undefined)
                            }}
                          >
                            <SelectTrigger>
                              <SelectValue placeholder={t('peerFriendsTab')} />
                            </SelectTrigger>
                            <SelectContent>
                              {(() => {
                                const noLedger = friends.filter(
                                  (f) => f.friendLedgerStatus === 'NONE',
                                )
                                const invited = friends.filter(
                                  (f) => f.friendLedgerStatus === 'INVITED',
                                )
                                const active = friends.filter(
                                  (f) => f.friendLedgerStatus === 'ACTIVE',
                                )
                                return (
                                  <>
                                    {noLedger.length > 0 && (
                                      <SelectGroup>
                                        <SelectLabel>
                                          {t('friendsSection')}
                                        </SelectLabel>
                                        {noLedger.map((f) => (
                                          <SelectItem
                                            key={f.accountId}
                                            value={f.accountId}
                                          >
                                            <FriendOptionContent
                                              name={f.name}
                                              email={f.email}
                                            />
                                          </SelectItem>
                                        ))}
                                      </SelectGroup>
                                    )}
                                    {invited.length > 0 && (
                                      <SelectGroup>
                                        <SelectLabel>
                                          {t('pendingInvitationsSection')}
                                        </SelectLabel>
                                        {invited.map((f) => (
                                          <SelectItem
                                            key={f.accountId}
                                            value={f.accountId}
                                          >
                                            <FriendOptionContent
                                              name={f.name}
                                              email={f.email}
                                              badge={t('alreadyInvited')}
                                            />
                                          </SelectItem>
                                        ))}
                                      </SelectGroup>
                                    )}
                                    {active.length > 0 && (
                                      <SelectGroup>
                                        <SelectLabel>
                                          {t('activeFriendExpensesSection')}
                                        </SelectLabel>
                                        {active.map((f) => (
                                          <SelectItem
                                            key={f.accountId}
                                            value={f.accountId}
                                            disabled
                                          >
                                            <FriendOptionContent
                                              name={f.name}
                                              email={f.email}
                                              badge={t('alreadyHasLedger')}
                                            />
                                          </SelectItem>
                                        ))}
                                      </SelectGroup>
                                    )}
                                  </>
                                )
                              })()}
                            </SelectContent>
                          </Select>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  )}
                </TabsContent>

                <TabsContent value="email" className="mt-0 flex flex-col gap-3">
                  <FormField
                    control={form.control}
                    name="peerEmail"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>{t('emailLabel')}</FormLabel>
                        <FormControl>
                          <Input
                            type="email"
                            className="text-base"
                            autoComplete="email"
                            spellCheck={false}
                            placeholder="friend@example.com"
                            {...field}
                            value={field.value ?? ''}
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                </TabsContent>

                <TabsContent value="link" className="mt-0 flex flex-col gap-3">
                  <p className="text-sm text-muted-foreground">
                    {t('linkHelp')}
                  </p>
                  <FormField
                    control={form.control}
                    name="temporaryName"
                    render={({ field }) => (
                      <FormItem>
                        <FormLabel>{t('temporaryNameLabel')}</FormLabel>
                        <FormDescription>
                          {t('temporaryNameHelp')}
                        </FormDescription>
                        <FormControl>
                          <Input
                            type="text"
                            className="text-base"
                            spellCheck={false}
                            autoComplete="off"
                            {...field}
                            value={field.value ?? ''}
                          />
                        </FormControl>
                        <FormMessage />
                      </FormItem>
                    )}
                  />
                </TabsContent>
              </Tabs>

              <FormField
                control={form.control}
                name="currencyCode"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>
                      {tGroupForm('CurrencyCodeField.label')}
                    </FormLabel>
                    <CurrencySelector
                      aria-label={tGroupForm('CurrencyCodeField.label')}
                      currencies={currencies}
                      // oxlint-disable-next-line react/incompatible-library -- react-hook-form watch reads during render by design.
                      defaultValue={form.watch(field.name) ?? ''}
                      pinnedCurrencyCode={form.watch(field.name) ?? undefined}
                      onValueChange={(newCurrency) => {
                        field.onChange(newCurrency)
                        const currency =
                          getCurrency(newCurrency) ??
                          ({
                            code: '',
                            symbol: '',
                            rounding: 0,
                            decimal_digits: 2,
                          } as const)
                        if (
                          currency.code.length ||
                          form.getFieldState('currency').isTouched
                        )
                          form.setValue('currency', currency.symbol, {
                            shouldValidate: true,
                            shouldTouch: true,
                            shouldDirty: true,
                          })
                      }}
                      isLoading={false}
                    />
                    <FormMessage />
                  </FormItem>
                )}
              />

              <FormField
                control={form.control}
                name="currency"
                render={({ field }) => (
                  <FormItem hidden={!!form.watch('currencyCode')?.length}>
                    <FormLabel>{tGroupForm('CurrencyField.label')}</FormLabel>
                    <FormControl>
                      <Input className="text-base" maxLength={5} {...field} />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />

              <FormField
                control={form.control}
                name="information"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>{t('infoLabel')}</FormLabel>
                    <FormControl>
                      <Textarea
                        rows={2}
                        className="text-base"
                        placeholder={t('infoPlaceholder')}
                        {...field}
                        value={field.value ?? ''}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />

              <div className="flex justify-end gap-2">
                <Button
                  variant="ghost"
                  nativeButton={false}
                  render={<Link to="/" />}
                >
                  {tCommon('back')}
                </Button>
                <SubmitButton loadingContent={t('title')}>
                  {t('title')}
                </SubmitButton>
              </div>
            </form>
          </Form>
        </CardContent>
      </Card>
    </>
  )
}
