import type { ConversionSource } from './conversion'
import type { RemainderAllocationMode, SplitMode } from './enums'
import {
  addExactAmount,
  convertByRate,
  exactAmountToNumber,
  exactFromFraction,
  exactFromInteger,
  exactZero,
  type ExactAmount,
} from './exact-math'
import { computeExactSharesFromItems } from './itemized-expenses'
import { distributeRemainder } from './remainder-distribution'
import { calculateExactShares } from './totals'

type ParticipantLike = { id: string; name?: string }

type PayerShare = {
  shares: number
  participant: ParticipantLike
}

type BalanceItem = {
  amount: number
  splitMode: SplitMode
  paidFor: Array<{ participant: string; shares: number }>
}

type BalanceItemizedRemainder = {
  splitMode: SplitMode
  paidFor: Array<{ participant: string; shares: number }>
  allocationMode?: RemainderAllocationMode
}

export type BalanceExpense = {
  id?: string
  amount: number
  splitMode: SplitMode
  paidBySplitMode: SplitMode
  paidByList: PayerShare[]
  paidFor: PayerShare[]
  originalAmount?: number | null
  originalCurrency?: string | null
  conversionRate?: number | string | null
  conversionSource?: ConversionSource | null
  /** Present on balance-read paths; enables precise ITEMIZED accumulation. */
  items?: BalanceItem[]
  itemizedRemainder?: BalanceItemizedRemainder | null
  [key: string]: unknown
}

export type Balances = Record<
  string,
  { paid: number; paidFor: number; total: number }
>

export type SuggestedSettlement = {
  from: string
  to: string
  amount: number
}

export type CurrencyBalanceSummary = {
  currencyCode: string
  balances: Balances
  suggestedSettlements: SuggestedSettlement[]
}

function isCrossCurrency(expense: BalanceExpense): boolean {
  return Boolean(expense.originalCurrency && expense.conversionRate)
}

function addExact(
  target: Map<string, ExactAmount>,
  shares: Record<string, ExactAmount>,
): void {
  for (const [id, value] of Object.entries(shares)) {
    const current = target.get(id)
    target.set(id, current ? addExactAmount(current, value) : value)
  }
}

function exactSharesRecord(
  exact: Map<string, ExactAmount>,
): Record<string, ExactAmount> {
  return Object.fromEntries(exact)
}

/** For literal modes, give amount−Σshares residual to the primary payer. */
function applyLiteralResidual(
  exact: Record<string, ExactAmount>,
  amount: number,
  payerId: string | undefined,
): Record<string, ExactAmount> {
  if (payerId == null) return exact
  const sum = Object.values(exact).reduce(
    (total, value) => total + exactAmountToNumber(value),
    0,
  )
  const diff = amount - Math.round(sum)
  if (diff === 0) return exact
  const next = { ...exact }
  const current = next[payerId]
  next[payerId] = current
    ? addExactAmount(current, { numerator: BigInt(diff), denominator: 1n })
    : { numerator: BigInt(diff), denominator: 1n }
  return next
}

type ExactLedgerShares = {
  paidBy: Record<string, ExactAmount>
  paidFor: Record<string, ExactAmount>
}

type ExactNativeShares = ExactLedgerShares & {
  amount: number
  currencyCode: string
}

function getItemizedMemberIds(
  expense: BalanceExpense,
  items: BalanceItem[],
): string[] {
  return [
    ...new Set([
      ...expense.paidFor.map((p) => p.participant.id),
      ...expense.paidByList.map((p) => p.participant.id),
      ...items.flatMap((item) => item.paidFor.map((p) => p.participant)),
      ...(expense.itemizedRemainder?.paidFor.map((p) => p.participant) ?? []),
    ]),
  ]
}

function getExactExpenseShares(
  expense: BalanceExpense,
  mode: 'LEDGER',
): ExactLedgerShares
function getExactExpenseShares(
  expense: BalanceExpense,
  mode: 'NATIVE',
  groupCurrencyCode: string | null | undefined,
): ExactNativeShares
function getExactExpenseShares(
  expense: BalanceExpense,
  mode: 'LEDGER' | 'NATIVE',
  groupCurrencyCode?: string | null,
): ExactLedgerShares & { amount?: number; currencyCode?: string } {
  if (mode === 'NATIVE') {
    const crossCurrency = isCrossCurrency(expense)
    const currencyCode = crossCurrency
      ? expense.originalCurrency!
      : (groupCurrencyCode ?? '')
    const amount = crossCurrency
      ? (expense.originalAmount ?? expense.amount)
      : expense.amount
    const primaryPayerId = expense.paidByList[0]?.participant.id

    const paidBySplitMode: SplitMode =
      expense.paidBySplitMode === 'ITEMIZED'
        ? 'BY_AMOUNT'
        : expense.paidBySplitMode
    let paidBy = calculateExactShares({
      amount,
      splitMode: paidBySplitMode,
      participants: expense.paidByList.map((payer) => ({
        id: payer.participant.id,
        shares: Number(payer.shares),
      })),
    })
    if (
      paidBySplitMode === 'BY_AMOUNT' ||
      expense.paidBySplitMode === 'ITEMIZED'
    ) {
      paidBy = applyLiteralResidual(paidBy, amount, primaryPayerId)
    }

    let paidFor: Record<string, ExactAmount>
    if (
      expense.splitMode === 'ITEMIZED' &&
      Array.isArray(expense.items) &&
      expense.items.length > 0
    ) {
      paidFor = computeExactSharesFromItems(
        expense.items,
        getItemizedMemberIds(expense, expense.items),
        amount,
        expense.itemizedRemainder ?? undefined,
      )
    } else {
      const splitMode: SplitMode =
        expense.splitMode === 'ITEMIZED' ? 'BY_SHARES' : expense.splitMode
      paidFor = calculateExactShares({
        amount,
        splitMode,
        participants: expense.paidFor.map((participant) => ({
          id: participant.participant.id,
          shares: Number(participant.shares),
        })),
      })
      if (expense.splitMode === 'BY_AMOUNT')
        paidFor = applyLiteralResidual(paidFor, amount, primaryPayerId)
    }

    return { paidBy, paidFor, amount, currencyCode }
  }

  const crossCurrency = isCrossCurrency(expense)
  const primaryPayerId = expense.paidByList[0]?.participant.id

  // PaidBy side (may be cross-currency)
  const payerBase = crossCurrency
    ? (expense.originalAmount ?? expense.amount)
    : expense.amount
  const paidBySplitMode: SplitMode =
    expense.paidBySplitMode === 'ITEMIZED'
      ? 'BY_AMOUNT'
      : expense.paidBySplitMode

  let exactPaidBy = calculateExactShares({
    amount: payerBase,
    splitMode: paidBySplitMode,
    participants: expense.paidByList.map((p) => ({
      id: p.participant.id,
      shares: Number(p.shares),
    })),
  })

  if (crossCurrency) {
    // Prefer amount/originalAmount so minor-unit scale matches the stored
    // ledger total when currencies have different decimal_digits.
    const originalAmount = expense.originalAmount ?? expense.amount
    const scale =
      originalAmount !== 0
        ? expense.amount / originalAmount
        : Number(expense.conversionRate)
    const converted: Record<string, ExactAmount> = {}
    for (const [id, share] of Object.entries(exactPaidBy)) {
      converted[id] = {
        numerator: BigInt(Math.round(exactAmountToNumber(share) * scale)),
        denominator: 1n,
      }
    }
    exactPaidBy = converted
  } else if (
    paidBySplitMode === 'BY_AMOUNT' ||
    expense.paidBySplitMode === 'ITEMIZED'
  ) {
    // Literal cents: residual vs ledger amount goes to primary payer
    exactPaidBy = applyLiteralResidual(
      exactPaidBy,
      expense.amount,
      primaryPayerId,
    )
  }

  // PaidFor side (always ledger currency)
  let exactPaidFor: Record<string, ExactAmount>

  // ITEMIZED with items: accumulate exact rational shares from items so
  // per-expense remainder tie-breaks don't leak into group totals.
  // Fall back to stored paidFor when items are absent (tests, totals).
  if (
    expense.splitMode === 'ITEMIZED' &&
    !crossCurrency &&
    Array.isArray(expense.items) &&
    expense.items.length > 0
  ) {
    exactPaidFor = computeExactSharesFromItems(
      expense.items,
      getItemizedMemberIds(expense, expense.items),
      expense.amount,
      expense.itemizedRemainder ?? undefined,
    )
  } else {
    const paidForSplitMode: SplitMode =
      expense.splitMode === 'ITEMIZED' && crossCurrency
        ? 'BY_SHARES'
        : expense.splitMode

    let paidForBase = expense.amount
    if (
      crossCurrency &&
      expense.conversionRate != null &&
      expense.splitMode === 'BY_AMOUNT'
    ) {
      paidForBase = expense.originalAmount ?? expense.amount
    }

    exactPaidFor = calculateExactShares({
      amount: paidForBase,
      splitMode: paidForSplitMode,
      participants: expense.paidFor.map((p) => ({
        id: p.participant.id,
        shares: Number(p.shares),
      })),
    })

    if (
      crossCurrency &&
      expense.conversionRate != null &&
      expense.splitMode === 'BY_AMOUNT'
    ) {
      const originalAmount = expense.originalAmount ?? expense.amount
      const scale =
        originalAmount !== 0
          ? expense.amount / originalAmount
          : Number(expense.conversionRate)
      const converted: Record<string, ExactAmount> = {}
      for (const [id, share] of Object.entries(exactPaidFor)) {
        converted[id] = convertByRate(share, scale)
      }
      exactPaidFor = converted
    } else if (
      (expense.splitMode === 'BY_AMOUNT' ||
        (expense.splitMode === 'ITEMIZED' && !crossCurrency)) &&
      !crossCurrency
    ) {
      exactPaidFor = applyLiteralResidual(
        exactPaidFor,
        expense.amount,
        primaryPayerId,
      )
    }
  }

  return { paidBy: exactPaidBy, paidFor: exactPaidFor }
}

export function getBalances(expenses: BalanceExpense[]): Balances {
  const globalPaid = new Map<string, ExactAmount>()
  const globalPaidFor = new Map<string, ExactAmount>()
  let totalAmount = 0

  for (const expense of expenses) {
    totalAmount += expense.amount
    const { paidBy, paidFor } = getExactExpenseShares(expense, 'LEDGER')
    addExact(globalPaid, paidBy)
    addExact(globalPaidFor, paidFor)
  }

  const paid = distributeRemainder(exactSharesRecord(globalPaid), totalAmount, {
    seed: 0,
  })
  const paidFor = distributeRemainder(
    exactSharesRecord(globalPaidFor),
    totalAmount,
    { seed: 0 },
  )

  const ids = new Set([
    ...globalPaid.keys(),
    ...globalPaidFor.keys(),
    ...Object.keys(paid),
    ...Object.keys(paidFor),
  ])

  const entries: Array<[string, Balances[string]]> = []
  for (const id of ids) {
    const p = (paid[id] ?? 0) + 0
    const pf = (paidFor[id] ?? 0) + 0
    entries.push([id, { paid: p, paidFor: pf, total: p - pf + 0 }])
  }

  return Object.fromEntries(entries)
}

/**
 * Compute balances in each expense's entered currency. These are deliberately
 * separate from getBalances(), whose values are normalized to the ledger.
 */
export function getBalancesByCurrency(
  expenses: BalanceExpense[],
  groupCurrencyCode: string | null | undefined,
): Record<string, Balances> {
  const paidByCurrency = new Map<string, Map<string, ExactAmount>>()
  const paidForByCurrency = new Map<string, Map<string, ExactAmount>>()
  const totalsByCurrency = new Map<string, number>()

  for (const expense of expenses) {
    const { currencyCode, amount, paidBy, paidFor } = getExactExpenseShares(
      expense,
      'NATIVE',
      groupCurrencyCode,
    )
    let paid = paidByCurrency.get(currencyCode)
    if (!paid) {
      paid = new Map<string, ExactAmount>()
      paidByCurrency.set(currencyCode, paid)
    }
    let paidForAccumulator = paidForByCurrency.get(currencyCode)
    if (!paidForAccumulator) {
      paidForAccumulator = new Map<string, ExactAmount>()
      paidForByCurrency.set(currencyCode, paidForAccumulator)
    }
    totalsByCurrency.set(
      currencyCode,
      (totalsByCurrency.get(currencyCode) ?? 0) + amount,
    )

    addExact(paid, paidBy)
    addExact(paidForAccumulator, paidFor)
  }

  const summaries: Array<[string, Balances]> = []
  for (const [currencyCode, totalAmount] of totalsByCurrency) {
    const paid = distributeRemainder(
      exactSharesRecord(paidByCurrency.get(currencyCode) ?? new Map()),
      totalAmount,
      { seed: 0 },
    )
    const paidFor = distributeRemainder(
      exactSharesRecord(paidForByCurrency.get(currencyCode) ?? new Map()),
      totalAmount,
      { seed: 0 },
    )
    const balances: Array<[string, Balances[string]]> = []
    const ids = new Set([...Object.keys(paid), ...Object.keys(paidFor)])
    for (const id of ids) {
      const participantPaid = (paid[id] ?? 0) + 0
      const participantPaidFor = (paidFor[id] ?? 0) + 0
      balances.push([
        id,
        {
          paid: participantPaid,
          paidFor: participantPaidFor,
          total: participantPaid - participantPaidFor + 0,
        },
      ])
    }
    summaries.push([currencyCode, Object.fromEntries(balances)])
  }
  return Object.fromEntries(summaries)
}

export function getCurrencyBalanceSummaries(
  expenses: BalanceExpense[],
  groupCurrencyCode: string | null | undefined,
): CurrencyBalanceSummary[] {
  return Object.entries(getBalancesByCurrency(expenses, groupCurrencyCode)).map(
    ([currencyCode, balances]) => {
      const suggestedSettlements = getSuggestedSettlements(balances)
      return {
        currencyCode,
        balances: getPublicBalances(suggestedSettlements),
        suggestedSettlements,
      }
    },
  )
}

export function getPublicBalances(
  suggestedSettlements: SuggestedSettlement[],
): Balances {
  const balances = new Map<string, Balances[string]>()
  const getBalance = (id: string): Balances[string] => {
    let balance = balances.get(id)
    if (!balance) {
      balance = { paid: 0, paidFor: 0, total: 0 }
      balances.set(id, balance)
    }
    return balance
  }
  for (const settlement of suggestedSettlements) {
    const from = getBalance(settlement.from)
    const to = getBalance(settlement.to)

    from.paidFor += settlement.amount
    from.total -= settlement.amount

    to.paid += settlement.amount
    to.total += settlement.amount
  }
  return Object.fromEntries(balances)
}

/**
 * A comparator that is stable across suggested settlements. This ensures that a
 * participant executing a suggested settlement does not result in completely
 * new repayment suggestions.
 */
function compareBalancesForSettlements(
  b1: { participantId: string; total: number },
  b2: { participantId: string; total: number },
): number {
  // positive balances come before negative balances
  if (b1.total > 0 && 0 > b2.total) {
    return -1
  } else if (b2.total > 0 && 0 > b1.total) {
    return 1
  }
  // if signs match, sort based on userid
  return b1.participantId < b2.participantId ? -1 : 1
}

export function getSuggestedSettlements(
  balances: Balances,
): SuggestedSettlement[] {
  const balancesArray = Object.entries(balances)
    .map(([participantId, { total }]) => ({ participantId, total }))
    .filter((b) => b.total !== 0)
  balancesArray.sort(compareBalancesForSettlements)
  const suggestedSettlements: SuggestedSettlement[] = []
  while (balancesArray.length > 1) {
    const first = balancesArray[0]
    const last = balancesArray[balancesArray.length - 1]
    const amount = first.total + last.total
    if (first.total > -last.total) {
      suggestedSettlements.push({
        from: last.participantId,
        to: first.participantId,
        amount: -last.total,
      })
      first.total = amount
      balancesArray.pop()
    } else {
      suggestedSettlements.push({
        from: last.participantId,
        to: first.participantId,
        amount: first.total,
      })
      last.total = amount
      balancesArray.shift()
    }
  }
  return suggestedSettlements.filter(
    ({ amount }) => Math.round(amount) + 0 !== 0,
  )
}

/**
 * Derive deterministic pairwise obligations for one expense using the same
 * balances -> suggested settlements pipeline as group balances. Amounts are in
 * the expense's ledger currency; `from` owes `to`.
 */
export function getExpenseObligations(
  expense: BalanceExpense,
): SuggestedSettlement[] {
  return getSuggestedSettlements(getBalances([expense]))
}

type DirectObligationPair = {
  /** Canonical lower participant id; `exact` is the signed amount a owes b. */
  a: string
  b: string
  exact: ExactAmount
}

type DirectObligationState = {
  pairs: Map<string, DirectObligationPair>
}

type DirectEdge = DirectObligationPair & {
  /** Reconciled integer minor units that `a` owes `b` (negative reverses). */
  value: number
}

function getPairKey(left: string, right: string): string {
  return left < right ? `${left}\u0000${right}` : `${right}\u0000${left}`
}

function sumExactAmounts(amounts: Iterable<ExactAmount>): ExactAmount {
  let total = exactZero()
  for (const amount of amounts) total = addExactAmount(total, amount)
  return total
}

/**
 * Choose the payer weights that split each beneficiary share across payers.
 * Normal expenses use their exact contribution P_i directly. Degenerate payer
 * totals (ΣP <= 0, such as zero or negative expenses) fall back to stored
 * paidBy shares when all stored shares share a sign and have a nonzero total
 * (negative shares are flipped to positive weights), and otherwise split
 * equally among the payers. Never divides by zero.
 */
function getPayerWeights(
  expense: BalanceExpense,
  paidBy: Record<string, ExactAmount>,
): { weights: Record<string, ExactAmount>; total: ExactAmount } {
  const total = sumExactAmounts(Object.values(paidBy))
  if (total.numerator > 0n) return { weights: paidBy, total }

  const stored: Record<string, ExactAmount> = {}
  let storedValid = true
  for (const payer of expense.paidByList) {
    const shares = Number(payer.shares)
    if (!Number.isFinite(shares) || !Number.isInteger(shares)) {
      storedValid = false
      break
    }
    const current = stored[payer.participant.id]
    stored[payer.participant.id] = current
      ? addExactAmount(current, exactFromInteger(shares))
      : exactFromInteger(shares)
  }
  if (storedValid) {
    const storedValues = Object.values(stored)
    const storedTotal = sumExactAmounts(storedValues)
    if (
      storedTotal.numerator > 0n &&
      storedValues.every((value) => value.numerator >= 0n)
    ) {
      return { weights: stored, total: storedTotal }
    }
    if (
      storedTotal.numerator < 0n &&
      storedValues.every((value) => value.numerator <= 0n)
    ) {
      const positiveWeights: Record<string, ExactAmount> = {}
      for (const [id, value] of Object.entries(stored)) {
        positiveWeights[id] = exactFromFraction(
          -value.numerator,
          value.denominator,
        )
      }
      return {
        weights: positiveWeights,
        total: exactFromFraction(
          -storedTotal.numerator,
          storedTotal.denominator,
        ),
      }
    }
  }

  const payerIds = Object.keys(paidBy)
  if (payerIds.length === 0) return { weights: {}, total: exactZero() }
  const weights: Record<string, ExactAmount> = {}
  for (const id of payerIds) weights[id] = exactFromInteger(1)
  return { weights, total: exactFromInteger(payerIds.length) }
}

function addExpenseDirectObligations(
  state: DirectObligationState,
  expense: BalanceExpense,
  shares: ExactLedgerShares,
): void {
  const { paidBy, paidFor } = shares
  const payerIds = Object.keys(paidBy)
  const beneficiaryIds = Object.keys(paidFor)
  const { weights, total: weightTotal } = getPayerWeights(expense, paidBy)

  // Register every payer/beneficiary relationship from this expense as support,
  // even for zero-share rows. Reconciliation may need a shared-expense pair to
  // absorb a global rounding cent, but must never invent an unrelated pair.
  for (const beneficiaryId of beneficiaryIds) {
    for (const payerId of payerIds) {
      if (beneficiaryId === payerId) continue
      const key = getPairKey(beneficiaryId, payerId)
      if (state.pairs.has(key)) continue
      const [a, b] =
        beneficiaryId < payerId
          ? [beneficiaryId, payerId]
          : [payerId, beneficiaryId]
      state.pairs.set(key, { a, b, exact: exactZero() })
    }
  }

  if (weightTotal.numerator <= 0n) return

  for (const [beneficiaryId, beneficiaryShare] of Object.entries(paidFor)) {
    if (beneficiaryShare.numerator === 0n) continue
    for (const [payerId, payerWeight] of Object.entries(weights)) {
      if (beneficiaryId === payerId || payerWeight.numerator === 0n) continue
      // Beneficiary debt to payer = S_b * P_i / ΣP, accumulated as an exact
      // rational without float rounding.
      const debt = exactFromFraction(
        beneficiaryShare.numerator *
          payerWeight.numerator *
          weightTotal.denominator,
        beneficiaryShare.denominator *
          payerWeight.denominator *
          weightTotal.numerator,
      )
      if (debt.numerator === 0n) continue
      const pair = state.pairs.get(getPairKey(beneficiaryId, payerId))
      if (!pair) continue
      const signed =
        beneficiaryId === pair.a
          ? debt
          : { numerator: -debt.numerator, denominator: debt.denominator }
      pair.exact = addExactAmount(pair.exact, signed)
    }
  }
}

/** Round to the nearest integer; exact halves round away from zero. */
function roundExactToInteger(amount: ExactAmount): number {
  if (amount.numerator === 0n) return 0
  const negative = amount.numerator < 0n
  const absNumerator = negative ? -amount.numerator : amount.numerator
  const quotient = absNumerator / amount.denominator
  const remainder = absNumerator % amount.denominator
  const rounded =
    remainder * 2n >= amount.denominator ? quotient + 1n : quotient
  const result = Number(rounded)
  return negative ? -result : result
}

/**
 * Convert exact pairwise obligations into integer direct settlements.
 *
 * Exact pair values are rounded once, then each participant's residual against
 * the simplified target (`getBalances` totals) is routed along a deterministic
 * spanning forest of the shared-expense support graph. Every connected
 * component stays zero-sum. If global remainder distribution spills a rounding
 * cent across otherwise disconnected components, the component discrepancy is
 * absorbed by its canonical (smallest id) participant so all other participants
 * still match the simplified projection exactly.
 */
function settleDirectObligations(
  state: DirectObligationState,
  targets: Record<string, number>,
): SuggestedSettlement[] {
  const edges: DirectEdge[] = [...state.pairs.values()].map((pair) => ({
    a: pair.a,
    b: pair.b,
    exact: pair.exact,
    value: roundExactToInteger(pair.exact),
  }))
  if (edges.length === 0) return []

  // Prefer real obligations in the spanning forest; zero-net shared-expense
  // pairs only connect vertices that would otherwise be isolated.
  edges.sort((left, right) => {
    const leftHasExact = left.exact.numerator !== 0n
    const rightHasExact = right.exact.numerator !== 0n
    if (leftHasExact !== rightHasExact) return leftHasExact ? -1 : 1
    if (left.a !== right.a) return left.a < right.a ? -1 : 1
    if (left.b !== right.b) return left.b < right.b ? -1 : 1
    return 0
  })

  const vertexIds = [
    ...new Set(edges.flatMap((edge) => [edge.a, edge.b])),
  ].sort()
  const vertexIndex = new Map(vertexIds.map((id, index) => [id, index]))
  const dsu = vertexIds.map((_, index) => index)
  const find = (index: number): number => {
    let root = index
    while (dsu[root] !== root) root = dsu[root]!
    let cursor = index
    while (dsu[cursor] !== root) {
      const next = dsu[cursor]!
      dsu[cursor] = root
      cursor = next
    }
    return root
  }
  const union = (left: number, right: number): boolean => {
    const leftRoot = find(left)
    const rightRoot = find(right)
    if (leftRoot === rightRoot) return false
    if (leftRoot < rightRoot) dsu[rightRoot] = leftRoot
    else dsu[leftRoot] = rightRoot
    return true
  }

  const treeAdjacency = new Map<
    string,
    Array<{ neighbor: string; edge: DirectEdge }>
  >()
  for (const id of vertexIds) treeAdjacency.set(id, [])
  for (const edge of edges) {
    const leftIndex = vertexIndex.get(edge.a)!
    const rightIndex = vertexIndex.get(edge.b)!
    if (!union(leftIndex, rightIndex)) continue
    treeAdjacency.get(edge.a)!.push({ neighbor: edge.b, edge })
    treeAdjacency.get(edge.b)!.push({ neighbor: edge.a, edge })
  }

  const currentNet: Record<string, number> = {}
  for (const id of vertexIds) currentNet[id] = 0
  for (const edge of edges) {
    currentNet[edge.a] = (currentNet[edge.a] ?? 0) - edge.value + 0
    currentNet[edge.b] = (currentNet[edge.b] ?? 0) + edge.value + 0
  }

  const visited = new Set<string>()
  for (const start of vertexIds) {
    if (visited.has(start)) continue
    const componentVertices: string[] = []
    const componentStack = [start]
    visited.add(start)
    while (componentStack.length > 0) {
      const id = componentStack.pop()!
      componentVertices.push(id)
      for (const { neighbor } of treeAdjacency.get(id) ?? []) {
        if (visited.has(neighbor)) continue
        visited.add(neighbor)
        componentStack.push(neighbor)
      }
    }

    const canonical = componentVertices.reduce(
      (smallest, id) => (id < smallest ? id : smallest),
      componentVertices[0]!,
    )
    const componentTargetSum = componentVertices.reduce(
      (sum, id) => sum + (targets[id] ?? 0),
      0,
    )

    const residual: Record<string, number> = {}
    for (const id of componentVertices) {
      const target =
        (targets[id] ?? 0) - (id === canonical ? componentTargetSum : 0)
      residual[id] = target - (currentNet[id] ?? 0)
    }

    const parentOf = new Map<
      string,
      { parent: string; edge: DirectEdge } | null
    >()
    parentOf.set(canonical, null)
    const order: string[] = []
    const dfsStack = [canonical]
    while (dfsStack.length > 0) {
      const id = dfsStack.pop()!
      order.push(id)
      for (const { neighbor, edge } of treeAdjacency.get(id) ?? []) {
        if (parentOf.has(neighbor)) continue
        parentOf.set(neighbor, { parent: id, edge })
        dfsStack.push(neighbor)
      }
    }

    const subtreeResidual: Record<string, number> = {}
    for (let index = order.length - 1; index >= 0; index -= 1) {
      const id = order[index]!
      let sum = residual[id] ?? 0
      for (const { neighbor } of treeAdjacency.get(id) ?? []) {
        if (parentOf.get(neighbor)?.parent === id)
          sum += subtreeResidual[neighbor] ?? 0
      }
      subtreeResidual[id] = sum
    }

    for (const id of order) {
      if (id === canonical) continue
      const link = parentOf.get(id)
      if (link == null) continue
      const needed = subtreeResidual[id] ?? 0
      // Edge value is a owes b; increasing it raises b's net and lowers a's.
      link.edge.value += id === link.edge.b ? needed : -needed
    }
  }

  const settlements: SuggestedSettlement[] = []
  for (const edge of edges) {
    if (edge.value > 0) {
      settlements.push({ from: edge.a, to: edge.b, amount: edge.value })
    } else if (edge.value < 0) {
      settlements.push({ from: edge.b, to: edge.a, amount: -edge.value })
    }
  }
  settlements.sort((left, right) => {
    if (left.from !== right.from) return left.from < right.from ? -1 : 1
    if (left.to !== right.to) return left.to < right.to ? -1 : 1
    return 0
  })
  return settlements
}

function getTargetTotals(balances: Balances): Record<string, number> {
  const targets: Record<string, number> = {}
  for (const [id, balance] of Object.entries(balances)) {
    targets[id] = balance.total
  }
  return targets
}

/**
 * Direct (un-simplified) pairwise settlements in ledger currency: each leg is
 * the net obligation between two participants who shared expenses, in cents.
 * Participant nets equal getBalances() totals within each connected component
 * (up to the deterministic canonical adjustment for global rounding spillover
 * between disconnected components).
 */
export function getDirectSettlements(
  expenses: BalanceExpense[],
): SuggestedSettlement[] {
  const state: DirectObligationState = { pairs: new Map() }
  for (const expense of expenses) {
    addExpenseDirectObligations(
      state,
      expense,
      getExactExpenseShares(expense, 'LEDGER'),
    )
  }
  return settleDirectObligations(state, getTargetTotals(getBalances(expenses)))
}

/**
 * Direct pairwise settlements grouped by each expense's native currency, keyed
 * exactly like getBalancesByCurrency().
 */
export function getDirectSettlementsByCurrency(
  expenses: BalanceExpense[],
  groupCurrencyCode: string | null | undefined,
): Record<string, SuggestedSettlement[]> {
  const statesByCurrency = new Map<string, DirectObligationState>()
  for (const expense of expenses) {
    const shares = getExactExpenseShares(expense, 'NATIVE', groupCurrencyCode)
    let state = statesByCurrency.get(shares.currencyCode)
    if (!state) {
      state = { pairs: new Map() }
      statesByCurrency.set(shares.currencyCode, state)
    }
    addExpenseDirectObligations(state, expense, shares)
  }

  const balancesByCurrency = getBalancesByCurrency(expenses, groupCurrencyCode)
  return Object.fromEntries(
    Object.entries(balancesByCurrency).map(([currencyCode, balances]) => {
      const state = statesByCurrency.get(currencyCode) ?? { pairs: new Map() }
      return [
        currencyCode,
        settleDirectObligations(state, getTargetTotals(balances)),
      ]
    }),
  )
}
