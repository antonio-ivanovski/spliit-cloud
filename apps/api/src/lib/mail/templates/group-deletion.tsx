import { Heading, Link, Section, Text } from '@react-email/components'
import type { ReactElement } from 'react'

import { EmailButton } from './components/email-button'
import { EmailLayout } from './components/email-layout'
import { renderTemplate } from './render'
import type { RenderedEmail } from './types'

export type GroupDeletionBalanceSection = {
  heading: string
  lines: string[]
}

export type GroupDeletionEmailInput = {
  event: 'scheduled' | 'cancelled' | 'deleted'
  brandBaseUrl: string
  groupDisplayName: string
  /** Friend ledgers use peer-aware copy that avoids "group" wording. */
  isFriendLedger?: boolean
  /** Null when the requesting account was deleted or is otherwise unknown. */
  actorName?: string | null
  scheduledDeletionAtLabel?: string | null
  deletedAtLabel?: string | null
  balanceSections?: GroupDeletionBalanceSection[]
  hasUnsettledBalances?: boolean
  groupUrl: string
  exportUrl?: string | null
  unsubscribeUrl?: string
}

function startSentence(value: string): string {
  return value.length > 0
    ? value.charAt(0).toUpperCase() + value.slice(1)
    : value
}

/**
 * Keep regular group copy byte-for-byte; only friend display names are
 * lowercase.
 */
function sentenceDisplayNameFor(input: GroupDeletionEmailInput): string {
  return input.isFriendLedger === true
    ? startSentence(input.groupDisplayName)
    : input.groupDisplayName
}

function headingFor(
  event: GroupDeletionEmailInput['event'],
  isFriendLedger: boolean,
): string {
  switch (event) {
    case 'scheduled':
      return 'Deletion scheduled'
    case 'cancelled':
      return 'Deletion cancelled'
    case 'deleted':
      return isFriendLedger
        ? 'Friend ledger permanently deleted'
        : 'Group permanently deleted'
  }
}

function introFor(input: GroupDeletionEmailInput): string {
  const sentenceDisplayName = sentenceDisplayNameFor(input)
  const ledgerNoun = input.isFriendLedger ? 'friend ledger' : 'group'
  if (!input.actorName) {
    switch (input.event) {
      case 'scheduled':
        return `${sentenceDisplayName} is scheduled for permanent deletion on or after ${input.scheduledDeletionAtLabel ?? 'the scheduled date'}.`
      case 'cancelled':
        return `The scheduled deletion of ${input.groupDisplayName} was cancelled. The ${ledgerNoun} is active again and nothing was deleted.`
      case 'deleted':
        return `${sentenceDisplayName} was permanently deleted on ${input.deletedAtLabel ?? 'the scheduled date'}.`
    }
  }
  switch (input.event) {
    case 'scheduled':
      return `${input.actorName} scheduled ${input.groupDisplayName} for permanent deletion on or after ${input.scheduledDeletionAtLabel ?? 'the scheduled date'}.`
    case 'cancelled':
      return `${input.actorName} cancelled the scheduled deletion of ${input.groupDisplayName}. The ${ledgerNoun} is active again and nothing was deleted.`
    case 'deleted':
      return `${input.actorName} permanently deleted ${input.groupDisplayName} on ${input.deletedAtLabel ?? 'the scheduled date'}.`
  }
}

function balanceWarningFor(
  input: GroupDeletionEmailInput,
  hasUnsettledBalances: boolean,
): string | null {
  if (!hasUnsettledBalances) return null
  if (input.event === 'scheduled') {
    return input.isFriendLedger
      ? 'Deleting the friend ledger does not settle these balances. The friend ledger is read-only while deletion is pending; either of you can cancel the deletion to record payments before it is permanently removed.'
      : 'Deleting the group does not settle these balances. The group is read-only while deletion is pending; an admin must cancel the deletion to record payments before it is permanently removed.'
  }
  if (input.event === 'deleted') {
    return input.isFriendLedger
      ? 'These balances were not settled automatically when the friend ledger was deleted. Settle any outstanding amounts directly with your friend.'
      : 'These balances were not settled automatically when the group was deleted. Settle any outstanding amounts directly with the other participants.'
  }
  return null
}

function readOnlyNoticeFor(isFriendLedger: boolean): string {
  return isFriendLedger
    ? 'The friend ledger is read-only while deletion is pending. Either of you can cancel the deletion from Settings before it runs.'
    : 'The group is read-only while deletion is pending. An admin can cancel the deletion from the group settings before it runs.'
}

function exportSentenceFor(isFriendLedger: boolean): string {
  return isFriendLedger
    ? "Before deletion, you can export the friend ledger's expenses and records from Settings:"
    : "Before deletion, you can export the group's expenses and records from the group settings:"
}

function linkPromptFor(
  event: GroupDeletionEmailInput['event'],
  isFriendLedger: boolean,
): string {
  if (event === 'deleted') {
    return isFriendLedger ? 'View your friends' : 'View your groups'
  }
  return isFriendLedger ? 'View friend ledger' : 'View the group'
}

function buttonLabelFor(
  event: GroupDeletionEmailInput['event'],
  isFriendLedger: boolean,
): string {
  if (event === 'deleted') {
    return isFriendLedger ? 'View your friends' : 'View your groups'
  }
  return isFriendLedger ? 'View friend ledger' : 'View group'
}

function subjectFor(input: GroupDeletionEmailInput): string {
  switch (input.event) {
    case 'scheduled':
      return `[Spliit Cloud] Deletion scheduled for ${input.groupDisplayName}`
    case 'cancelled':
      return `[Spliit Cloud] Deletion cancelled for ${input.groupDisplayName}`
    case 'deleted':
      return `[Spliit Cloud] ${sentenceDisplayNameFor(input)} was permanently deleted`
  }
}

function textFor(input: GroupDeletionEmailInput): string {
  const isFriendLedger = input.isFriendLedger === true
  const intro = introFor(input)
  const warning = balanceWarningFor(input, input.hasUnsettledBalances === true)
  const balanceSections =
    input.event === 'cancelled'
      ? []
      : (input.balanceSections ?? []).filter(
          (section) => section.lines.length > 0,
        )
  const balances =
    balanceSections.length > 0
      ? `${balanceSections
          .map((section) => `${section.heading}:\n${section.lines.join('\n')}`)
          .join('\n\n')}\n\n`
      : ''
  const warningBlock = warning ? `${warning}\n\n` : ''
  if (input.event === 'scheduled') {
    const exportBlock = input.exportUrl
      ? `\n\n${exportSentenceFor(isFriendLedger)}\n${input.exportUrl}`
      : ''
    return (
      `${intro}\n\n` +
      `${readOnlyNoticeFor(isFriendLedger)}\n\n` +
      `${balances}${warningBlock}` +
      `${linkPromptFor(input.event, isFriendLedger)}:\n${input.groupUrl}${exportBlock}`
    )
  }
  if (input.event === 'deleted') {
    return (
      `${intro}\n\n` +
      `${balances}${warningBlock}` +
      `${linkPromptFor(input.event, isFriendLedger)}:\n${input.groupUrl}`
    )
  }
  return `${intro}\n\n${linkPromptFor(input.event, isFriendLedger)}:\n${input.groupUrl}`
}

export function GroupDeletionEmail(
  props: GroupDeletionEmailInput,
): ReactElement {
  const isFriendLedger = props.isFriendLedger === true
  const heading = headingFor(props.event, isFriendLedger)
  const intro = introFor(props)
  const warning = balanceWarningFor(props, props.hasUnsettledBalances === true)
  const balanceSections =
    props.event === 'cancelled'
      ? []
      : (props.balanceSections ?? []).filter(
          (section) => section.lines.length > 0,
        )
  const buttonLabel = buttonLabelFor(props.event, isFriendLedger)

  return (
    <EmailLayout
      preview={intro}
      brandBaseUrl={props.brandBaseUrl}
      unsubscribeUrl={props.unsubscribeUrl}
    >
      <Heading
        as="h1"
        className="m-0 mb-4 text-[24px] font-semibold tracking-tight text-[#0f172a]"
      >
        {heading}
      </Heading>
      <Text className="m-0 mb-4 text-[15px] leading-[24px] text-[#0f172a]">
        {intro}
      </Text>
      {props.event === 'scheduled' ? (
        <Text className="m-0 mb-4 text-[15px] leading-[24px] text-[#0f172a]">
          {readOnlyNoticeFor(isFriendLedger)}
        </Text>
      ) : null}
      {balanceSections.map((section, sectionIndex) => (
        <Section
          key={`${sectionIndex}:${section.heading}`}
          className="my-4 rounded-md border border-solid border-[#e5e7eb] bg-[#f8fafc] px-5 py-4"
        >
          <Text className="m-0 mb-2 text-[14px] leading-[20px] font-semibold text-[#0f172a]">
            {section.heading}
          </Text>
          {section.lines.map((line, index) => (
            <Text
              key={`${index}:${line}`}
              className="m-0 text-[14px] leading-[22px] text-[#0f172a]"
            >
              {line}
            </Text>
          ))}
        </Section>
      ))}
      {warning ? (
        <Section className="my-4 rounded-md border border-solid border-[#fde68a] bg-[#fffbeb] px-5 py-4">
          <Text className="m-0 text-[14px] leading-[22px] text-[#0f172a]">
            {warning}
          </Text>
        </Section>
      ) : null}
      <Section className="my-6 text-center">
        <EmailButton href={props.groupUrl} label={buttonLabel} />
      </Section>
      <Text className="m-0 mb-2 text-[14px] leading-[22px] text-[#0f172a]">
        If the button doesn&apos;t work, copy and paste this URL into your
        browser:
      </Text>
      <Text className="m-0 mb-4 text-[13px] leading-[20px] break-all text-[#64748b]">
        <Link href={props.groupUrl} className="text-[#64748b] underline">
          {props.groupUrl}
        </Link>
      </Text>
      {props.event === 'scheduled' && props.exportUrl ? (
        <Text className="m-0 text-[14px] leading-[22px] text-[#0f172a]">
          {exportSentenceFor(isFriendLedger)}{' '}
          <Link href={props.exportUrl} className="text-[#0f172a] underline">
            {props.exportUrl}
          </Link>
        </Text>
      ) : null}
    </EmailLayout>
  )
}

export async function renderGroupDeletionEmail(
  input: GroupDeletionEmailInput,
): Promise<RenderedEmail> {
  return renderTemplate(<GroupDeletionEmail {...input} />, {
    subject: subjectFor(input),
    text: textFor(input),
  })
}
