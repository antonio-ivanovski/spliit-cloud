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

function headingFor(event: GroupDeletionEmailInput['event']): string {
  switch (event) {
    case 'scheduled':
      return 'Deletion scheduled'
    case 'cancelled':
      return 'Deletion cancelled'
    case 'deleted':
      return 'Group permanently deleted'
  }
}

function introFor(input: GroupDeletionEmailInput): string {
  if (!input.actorName) {
    switch (input.event) {
      case 'scheduled':
        return `${input.groupDisplayName} is scheduled for permanent deletion on or after ${input.scheduledDeletionAtLabel ?? 'the scheduled date'}.`
      case 'cancelled':
        return `The scheduled deletion of ${input.groupDisplayName} was cancelled. The group is active again and nothing was deleted.`
      case 'deleted':
        return `${input.groupDisplayName} was permanently deleted on ${input.deletedAtLabel ?? 'the scheduled date'}.`
    }
  }
  switch (input.event) {
    case 'scheduled':
      return `${input.actorName} scheduled ${input.groupDisplayName} for permanent deletion on or after ${input.scheduledDeletionAtLabel ?? 'the scheduled date'}.`
    case 'cancelled':
      return `${input.actorName} cancelled the scheduled deletion of ${input.groupDisplayName}. The group is active again and nothing was deleted.`
    case 'deleted':
      return `${input.actorName} permanently deleted ${input.groupDisplayName} on ${input.deletedAtLabel ?? 'the scheduled date'}.`
  }
}

function balanceWarningFor(
  event: GroupDeletionEmailInput['event'],
  hasUnsettledBalances: boolean,
): string | null {
  if (!hasUnsettledBalances) return null
  if (event === 'scheduled') {
    return 'Deleting the group does not settle these balances. The group is read-only while deletion is pending; an admin must cancel the deletion to record payments before it is permanently removed.'
  }
  if (event === 'deleted') {
    return 'These balances were not settled automatically when the group was deleted. Settle any outstanding amounts directly with the other participants.'
  }
  return null
}

function subjectFor(input: GroupDeletionEmailInput): string {
  switch (input.event) {
    case 'scheduled':
      return `[Spliit Cloud] Deletion scheduled for ${input.groupDisplayName}`
    case 'cancelled':
      return `[Spliit Cloud] Deletion cancelled for ${input.groupDisplayName}`
    case 'deleted':
      return `[Spliit Cloud] ${input.groupDisplayName} was permanently deleted`
  }
}

function textFor(input: GroupDeletionEmailInput): string {
  const intro = introFor(input)
  const warning = balanceWarningFor(
    input.event,
    input.hasUnsettledBalances === true,
  )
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
      ? `\n\nBefore deletion, you can export the group's expenses and records from the group settings:\n${input.exportUrl}`
      : ''
    return (
      `${intro}\n\n` +
      `The group is read-only while deletion is pending. An admin can cancel the deletion from the group settings before it runs.\n\n` +
      `${balances}${warningBlock}` +
      `View the group:\n${input.groupUrl}${exportBlock}`
    )
  }
  if (input.event === 'deleted') {
    return (
      `${intro}\n\n` +
      `${balances}${warningBlock}` +
      `View your groups:\n${input.groupUrl}`
    )
  }
  return `${intro}\n\nView the group:\n${input.groupUrl}`
}

export function GroupDeletionEmail(
  props: GroupDeletionEmailInput,
): ReactElement {
  const heading = headingFor(props.event)
  const intro = introFor(props)
  const warning = balanceWarningFor(
    props.event,
    props.hasUnsettledBalances === true,
  )
  const balanceSections =
    props.event === 'cancelled'
      ? []
      : (props.balanceSections ?? []).filter(
          (section) => section.lines.length > 0,
        )
  const buttonLabel =
    props.event === 'deleted' ? 'View your groups' : 'View group'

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
          The group is read-only while deletion is pending. An admin can cancel
          the deletion from the group settings before it runs.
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
          Before deletion, you can export the group&apos;s expenses and records
          from the group settings:{' '}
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
