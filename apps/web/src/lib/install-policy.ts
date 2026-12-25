import { hasPwaUpdateBlockers } from '@/lib/pwa-update-blockers'

/**
 * Shared install-promotion timing and blockers. Kept outside the hook/service
 * pair so the Effect service does not import the React presentation module.
 */

const REMIND_DELAY_MS = 7 * 24 * 60 * 60 * 1000 // 7 days
const AUTO_OPEN_QUIET_MS = 10_000

export const INSTALL_PROMPT_TIMING = {
  AUTO_OPEN_QUIET_MS,
  REMIND_DELAY_MS,
} as const

/**
 * Whether routine update work must wait: unfinished-work blockers OR the user
 * was recently active. Shared by the promotion auto-open path.
 */
export function shouldDeferPromotionForActivity(
  lastActivityAt: number,
  now: number = Date.now(),
): boolean {
  return now - lastActivityAt < AUTO_OPEN_QUIET_MS
}

export function isPromotionBlockedByWork(): boolean {
  try {
    return hasPwaUpdateBlockers()
  } catch {
    return false
  }
}
