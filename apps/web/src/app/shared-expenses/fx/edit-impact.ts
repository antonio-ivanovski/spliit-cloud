import {
  isPendingAcceptanceLeg,
  pendingParticipantNamesForLeg,
  sharedExpenseCurrencyKey,
  type SharedExpenseFxLeg,
  type SharedExpenseFxParticipant,
  type SharedExpenseFxPreviewData,
  type SharedExpenseFxSnapshot,
} from './types'

export type SharedExpenseFxChangeStatus = 'changed' | 'added' | 'removed'

export type SharedExpenseFxLegImpact = {
  key: string
  status: SharedExpenseFxChangeStatus
  before: SharedExpenseFxLeg | null
  after: SharedExpenseFxLeg | null
  pending: boolean
  pendingNames: string[]
}

export type SharedExpenseFxRateImpact = {
  key: string
  status: SharedExpenseFxChangeStatus
  before: SharedExpenseFxSnapshot | null
  after: SharedExpenseFxSnapshot | null
}

export type SharedExpenseFxEditImpact = {
  legs: SharedExpenseFxLegImpact[]
  rates: SharedExpenseFxRateImpact[]
}

function snapshotFingerprint(snapshot: SharedExpenseFxSnapshot): string {
  return JSON.stringify({
    from: sharedExpenseCurrencyKey(snapshot.from),
    to: sharedExpenseCurrencyKey(snapshot.to),
    rate: snapshot.rate,
    source: snapshot.source,
    lookupDate: snapshot.lookupDate,
    asOfDate: snapshot.asOfDate,
    providerSources: snapshot.providerSources ?? null,
    via: snapshot.via ?? null,
  })
}

function legFingerprint(leg: SharedExpenseFxLeg): string {
  return JSON.stringify({
    amount: leg.amount,
    convertedAmount: leg.convertedAmount,
    destination: leg.destination
      ? sharedExpenseCurrencyKey(leg.destination)
      : null,
  })
}

function indexLegsByKey(
  legs: readonly SharedExpenseFxLeg[],
): Map<string, SharedExpenseFxLeg> {
  const seen = new Map<string, number>()
  const indexed = new Map<string, SharedExpenseFxLeg>()
  for (const leg of legs) {
    const base = `${leg.from}\u0000${leg.to}`
    const occurrence = seen.get(base) ?? 0
    seen.set(base, occurrence + 1)
    indexed.set(`${base}\u0000${occurrence}`, leg)
  }
  return indexed
}

function indexSnapshotsByKey(
  snapshots: readonly SharedExpenseFxSnapshot[],
): Map<string, SharedExpenseFxSnapshot> {
  return new Map(
    snapshots.map((snapshot) => [
      sharedExpenseCurrencyKey(snapshot.to),
      snapshot,
    ]),
  )
}

export function buildSharedExpenseFxEditImpact(args: {
  before: SharedExpenseFxPreviewData
  after: SharedExpenseFxPreviewData
  participants: readonly SharedExpenseFxParticipant[]
}): SharedExpenseFxEditImpact {
  const participantById = new Map(
    args.participants.map((participant) => [participant.id, participant]),
  )
  const beforeLegs = indexLegsByKey(args.before.legs)
  const afterLegs = indexLegsByKey(args.after.legs)
  const legKeys = [
    ...beforeLegs.keys(),
    ...[...afterLegs.keys()].filter((key) => !beforeLegs.has(key)),
  ]

  const legs: SharedExpenseFxLegImpact[] = []
  for (const key of legKeys) {
    const before = beforeLegs.get(key) ?? null
    const after = afterLegs.get(key) ?? null
    let status: SharedExpenseFxChangeStatus | null = null
    if (!before) status = 'added'
    else if (!after) status = 'removed'
    else if (legFingerprint(before) !== legFingerprint(after)) {
      status = 'changed'
    }
    if (!status) continue

    const pendingLeg = (after ?? before)!
    legs.push({
      key,
      status,
      before,
      after,
      pending:
        (before ? isPendingAcceptanceLeg(before, participantById) : false) ||
        (after ? isPendingAcceptanceLeg(after, participantById) : false),
      pendingNames: pendingParticipantNamesForLeg(
        pendingLeg,
        args.participants,
      ),
    })
  }

  const beforeSnapshots = indexSnapshotsByKey(args.before.snapshots)
  const afterSnapshots = indexSnapshotsByKey(args.after.snapshots)
  const snapshotKeys = [
    ...beforeSnapshots.keys(),
    ...[...afterSnapshots.keys()].filter((key) => !beforeSnapshots.has(key)),
  ]

  const rates: SharedExpenseFxRateImpact[] = []
  for (const key of snapshotKeys) {
    const before = beforeSnapshots.get(key) ?? null
    const after = afterSnapshots.get(key) ?? null
    let status: SharedExpenseFxChangeStatus | null = null
    if (!before) status = 'added'
    else if (!after) status = 'removed'
    else if (snapshotFingerprint(before) !== snapshotFingerprint(after)) {
      status = 'changed'
    }
    if (!status) continue
    rates.push({ key, status, before, after })
  }

  return { legs, rates }
}
