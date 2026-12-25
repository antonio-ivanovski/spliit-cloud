import { z } from 'zod'

import type { GroupShape } from '@/app/groups/[groupId]/expenses/expense-form/default-values'
import type {
  SplitPreset,
  SplitPresetTarget,
} from '@/app/groups/[groupId]/expenses/expense-form/split-presets'
import { sharesAsFixedUnits } from '@spliit/domain'

import { stableSharedParticipantIdentity } from './shared-participant-identity'

export const SHARED_SPLIT_PRESET_STORAGE_PREFIX =
  'spliit:shared-expenses:split-presets:v1:'

export const sharedPresetSplitModeSchema = z.enum([
  'EVENLY',
  'BY_SHARES',
  'BY_PERCENTAGE',
])
export type SharedPresetSplitMode = z.infer<typeof sharedPresetSplitModeSchema>

const stableSharedPresetIdentitySchema = z.string().refine((value) => {
  const separator = value.indexOf(':')
  if (separator <= 0 || separator === value.length - 1) return false
  const kind = value.slice(0, separator)
  return (
    (kind === 'account' || kind === 'pending') &&
    value.slice(separator + 1).trim().length > 0
  )
}, 'invalidIdentity')

const savedSharedSplitPresetParticipantSchema = z.object({
  identity: stableSharedPresetIdentitySchema,
  name: z.string().min(1),
  // Storage units matching SplitPreset: inclusion marker for EVENLY, fixed
  // share units for BY_SHARES, and basis points for BY_PERCENTAGE.
  shares: z.number().int().positive(),
})

const savedSharedSplitPresetSchema = z
  .object({
    id: z.string().min(1),
    ownerAccountId: z.string().min(1),
    name: z.string().trim().min(1),
    target: z.enum(['PAID_BY', 'PAID_FOR']),
    splitMode: sharedPresetSplitModeSchema,
    participants: z.array(savedSharedSplitPresetParticipantSchema).min(1),
    createdAt: z
      .string()
      .refine((value) => !Number.isNaN(Date.parse(value)), 'invalidDate'),
    updatedAt: z
      .string()
      .refine((value) => !Number.isNaN(Date.parse(value)), 'invalidDate'),
  })
  .superRefine((preset, ctx) => {
    const seen = new Set<string>()
    preset.participants.forEach((row, index) => {
      if (seen.has(row.identity)) {
        ctx.addIssue({
          code: 'custom',
          message: 'duplicateParticipant',
          path: ['participants', index, 'identity'],
        })
      }
      seen.add(row.identity)
    })
    if (
      preset.splitMode === 'BY_PERCENTAGE' &&
      preset.participants.reduce((total, row) => total + row.shares, 0) !==
        10000
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'percentageSum',
        path: ['participants'],
      })
    }
  })

export type SavedSharedSplitPreset = z.infer<
  typeof savedSharedSplitPresetSchema
>

export type SharedPresetPersistence = {
  accountId: string
  onRecordsChanged: (records: SavedSharedSplitPreset[]) => void
}

export function sharedSplitPresetStorageKey(accountId: string): string {
  return `${SHARED_SPLIT_PRESET_STORAGE_PREFIX}${encodeURIComponent(accountId)}`
}

function localStorageOrNull(): Storage | null {
  try {
    if (typeof window === 'undefined') return null
    return window.localStorage
  } catch {
    return null
  }
}

/** Read personal shared split presets scoped to one signed-in account. */
export function readSharedSplitPresets(
  accountId: string | null | undefined,
): SavedSharedSplitPreset[] {
  if (!accountId) return []
  const storage = localStorageOrNull()
  if (!storage) return []
  try {
    const raw = storage.getItem(sharedSplitPresetStorageKey(accountId))
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const records: SavedSharedSplitPreset[] = []
    const seenIds = new Set<string>()
    for (const entry of parsed) {
      const result = savedSharedSplitPresetSchema.safeParse(entry)
      if (!result.success) continue
      const preset = result.data
      if (preset.ownerAccountId !== accountId) continue
      if (seenIds.has(preset.id)) continue
      seenIds.add(preset.id)
      records.push(preset)
    }
    return records
  } catch {
    return []
  }
}

export function writeSharedSplitPresets(
  accountId: string | null | undefined,
  records: SavedSharedSplitPreset[],
): boolean {
  if (!accountId) return false
  const storage = localStorageOrNull()
  if (!storage) return false
  const validRecords = records.flatMap((record) => {
    const parsed = savedSharedSplitPresetSchema.safeParse(record)
    return parsed.success && parsed.data.ownerAccountId === accountId
      ? [parsed.data]
      : []
  })
  try {
    storage.setItem(
      sharedSplitPresetStorageKey(accountId),
      JSON.stringify(validRecords),
    )
    return true
  } catch {
    return false
  }
}

function nextPresetId() {
  try {
    return crypto.randomUUID()
  } catch {
    return `shared-preset-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
  }
}

/**
 * Serialize current form rows into stable-identity participant rows. Returns
 * null when there is nothing valid to save (for example BY_PERCENTAGE shares
 * that do not sum to 100%).
 */
export function serializeSharedPresetRows(args: {
  group: GroupShape
  splitMode: SharedPresetSplitMode
  rows: Array<{ participant: string; shares: number | string }>
}): SavedSharedSplitPreset['participants'] | null {
  const { group, splitMode, rows } = args
  const groupById = new Map(
    group.participants.map((participant, index) => [
      participant.id,
      { participant, index },
    ]),
  )
  const serialized: Array<
    SavedSharedSplitPreset['participants'][number] & {
      order: number
    }
  > = []
  const seenIdentities = new Set<string>()

  for (const row of rows) {
    const shares = Number(row.shares)
    if (!Number.isFinite(shares) || shares <= 0) continue
    const entry = groupById.get(row.participant)
    if (!entry) return null
    const identity = stableSharedParticipantIdentity(entry.participant)
    if (!identity || seenIdentities.has(identity)) return null
    const storedShares =
      splitMode === 'BY_PERCENTAGE'
        ? Math.round(shares * 100)
        : splitMode === 'BY_SHARES'
          ? sharesAsFixedUnits(shares)
          : 1
    if (!Number.isFinite(storedShares) || storedShares <= 0) return null
    seenIdentities.add(identity)
    serialized.push({
      identity,
      name: entry.participant.name,
      shares: storedShares,
      order: entry.index,
    })
  }

  if (serialized.length === 0) return null
  serialized.sort((left, right) => left.order - right.order)
  const participants = serialized.map(({ order: _order, ...row }) => row)
  if (
    splitMode === 'BY_PERCENTAGE' &&
    participants.reduce((total, row) => total + row.shares, 0) !== 10000
  ) {
    return null
  }
  return participants
}

export function resolveSharedSplitPreset(
  record: SavedSharedSplitPreset,
  group: GroupShape,
): SplitPreset | null {
  const assignable = group.participants.filter(
    (participant) => participant.canAssign !== false,
  )
  const participantByIdentity = new Map<string, string>()
  const ambiguousIdentities = new Set<string>()
  for (const participant of assignable) {
    const identity = stableSharedParticipantIdentity(participant)
    if (!identity) continue
    const existing = participantByIdentity.get(identity)
    if (existing && existing !== participant.id) {
      ambiguousIdentities.add(identity)
    } else {
      participantByIdentity.set(identity, participant.id)
    }
  }

  const matched: Array<{ participant: string; shares: number }> = []
  const seenParticipantIds = new Set<string>()
  for (const row of record.participants) {
    if (ambiguousIdentities.has(row.identity)) return null
    const participantId = participantByIdentity.get(row.identity)
    if (!participantId || seenParticipantIds.has(participantId)) return null
    seenParticipantIds.add(participantId)
    matched.push({ participant: participantId, shares: row.shares })
  }
  if (matched.length === 0) return null
  if (
    record.splitMode === 'BY_PERCENTAGE' &&
    matched.reduce((total, row) => total + row.shares, 0) !== 10000
  ) {
    return null
  }

  const participants =
    record.splitMode === 'EVENLY'
      ? matched.map((row) => ({ ...row, shares: 1 }))
      : matched

  return {
    id: record.id,
    name: record.name,
    scope: 'PERSONAL',
    ownerAccountId: record.ownerAccountId,
    target: record.target,
    splitMode: record.splitMode,
    participants,
    createdAt: new Date(record.createdAt),
    updatedAt: new Date(record.updatedAt),
  }
}

export function resolveSharedSplitPresets(
  records: SavedSharedSplitPreset[],
  group: GroupShape,
): SplitPreset[] {
  return records.flatMap((record) => {
    const resolved = resolveSharedSplitPreset(record, group)
    return resolved ? [resolved] : []
  })
}

export function saveSharedSplitPreset(args: {
  accountId: string
  group: GroupShape
  name: string
  target: SplitPresetTarget
  splitMode: SharedPresetSplitMode
  rows: Array<{ participant: string; shares: number | string }>
  existingId?: string | null
  now?: Date
}): {
  record: SavedSharedSplitPreset | null
  records: SavedSharedSplitPreset[]
} {
  const { accountId, group, target, splitMode, rows, existingId } = args
  const records = readSharedSplitPresets(accountId)
  const name = args.name.trim()
  if (!accountId || !name) return { record: null, records }
  const participants = serializeSharedPresetRows({ group, splitMode, rows })
  if (!participants) return { record: null, records }

  const existing = existingId
    ? records.find((candidate) => candidate.id === existingId)
    : undefined
  if (existingId && (!existing || existing.target !== target)) {
    return { record: null, records }
  }

  const nowIso = (args.now ?? new Date()).toISOString()
  const candidate: SavedSharedSplitPreset = {
    id: existing?.id ?? nextPresetId(),
    ownerAccountId: accountId,
    name,
    target,
    splitMode,
    participants,
    createdAt: existing?.createdAt ?? nowIso,
    updatedAt: nowIso,
  }
  const parsed = savedSharedSplitPresetSchema.safeParse(candidate)
  if (!parsed.success) return { record: null, records }
  const record = parsed.data
  const nextRecords = existing
    ? records.map((entry) => (entry.id === existing.id ? record : entry))
    : [...records, record]
  writeSharedSplitPresets(accountId, nextRecords)
  return { record, records: nextRecords }
}
