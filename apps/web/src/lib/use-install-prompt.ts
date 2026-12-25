import { Effect } from 'effect'
import { useCallback, useEffect } from 'react'

import type { InstallGuide } from '@/lib/install-guidance'
import {
  selectInstallReady,
  type PwaInstallService,
  type PwaInstallSnapshot,
} from '@/lib/services/pwa-install'
import { getPwaPageServices } from '@/lib/services/pwa-wiring'
import {
  createSnapshotBridge,
  useServiceSnapshot,
} from '@/lib/services/snapshot'

// Manual helper requests: the app menu opens the promotion dialog on demand,
// bypassing auto-promotion cooldowns. The dialog instance subscribes. This is
// UI event plumbing (a void fan-out), not an async coordinator: state lives in
// the install service.
const manualListeners = new Set<() => void>()

export function requestManualInstallOpen(): void {
  for (const listener of Array.from(manualListeners)) {
    try {
      listener()
    } catch {
      // Listener failures must not break menu interaction.
    }
  }
}

export function subscribeManualInstallRequests(
  listener: () => void,
): () => void {
  manualListeners.add(listener)
  return () => {
    manualListeners.delete(listener)
  }
}

export interface UseInstallPromptResult {
  /** Browser/platform-specific install guide, or null when unsupported. */
  guide: InstallGuide | null
  /** Whether a `beforeinstallprompt` event is currently available. */
  promptCaptured: boolean
  /** Whether the dialog currently has anything actionable to show. */
  readyToShow: boolean
  /** False once launched inside the installed app window. */
  installed: boolean
  /** Whether the dialog is currently open. */
  isOpen: boolean
  /** True when the open dialog was triggered by an explicit user action. */
  manualOpen: boolean
  /** Open the dialog (no-op unless auto-promotion is ready). */
  open: () => void
  /** Open the dialog on explicit user request, bypassing cooldowns. */
  openManual: () => void
  /** Close the dialog without recording any dismissal state. */
  close: () => void
  /** "Not now" — 7-day cooldown via localStorage. */
  remindLater: () => void
  /** "Don't ask again" — permanent suppression via localStorage. */
  dismiss: () => void
  /**
   * Trigger the deferred prompt (native-install only). Resolves to the user
   * choice; a native dismissal cools down like "Not now".
   */
  install: () => Promise<'accepted' | 'dismissed' | 'unavailable'>
}

// Closed-state bridge for renders without a page bundle (SSR, unit tests
// that render presentation without injecting a service). Never publishes;
// it only satisfies the subscription hook shape.
const CLOSED_SNAPSHOT: PwaInstallSnapshot = {
  guide: null,
  eligible: false,
  installed: false,
  promptCaptured: false,
  dismissed: false,
  remindAt: null,
  isOpen: false,
  manualOpen: false,
}
const CLOSED_BRIDGE = createSnapshotBridge(CLOSED_SNAPSHOT)

function resolveInstallService(
  injected?: PwaInstallService,
): PwaInstallService | null {
  if (injected) return injected
  try {
    return getPwaPageServices()?.install ?? null
  } catch {
    return null
  }
}

/**
 * Thin presentation binding over the page install service (Task 8).
 *
 * Native-prompt capture, eligibility, suppression, and promotion gating live
 * ONLY in PwaInstallService (page bundle, started in main.tsx before React
 * renders). This hook owns no listeners, no timers, no module capture state: it
 * subscribes to the service bridge and runs its (synchronous, infallible)
 * command Effects directly — Promise conversion at the React boundary only.
 *
 * The optional service parameter is the test seam (fresh instances per test, no
 * reset globals); production callers omit it and resolve the page bundle.
 * Without a bundle the hook renders a closed state and every command no-ops.
 *
 * The ACTIVATION BOUNDARY is preserved: install() takes the deferred prompt and
 * invokes prompt.prompt() DIRECTLY in the gesture callback, then adopts the
 * userChoice outcome into the service. No async scheduling runs before
 * invocation.
 *
 * Module note: services/pwa-install imports the pure helpers above (detection,
 * timing, blockers) while this module resolves the service through
 * services/pwa-wiring. All cross-module uses are deferred (inside factories,
 * effects, and renders), so the cycle never observes a half-initialized
 * binding.
 */
export function useInstallPrompt(
  injected?: PwaInstallService,
): UseInstallPromptResult {
  const service = resolveInstallService(injected)
  const snapshot = useServiceSnapshot(
    service?.bridge ?? CLOSED_BRIDGE,
    (current) => current,
  )

  const run = useCallback((effect: Effect.Effect<unknown>): void => {
    // Service commands are synchronous and infallible by contract; a
    // rejection here is a defect backstop, never user-visible state.
    void Effect.runPromise(effect).catch(() => undefined)
  }, [])

  // Manual helper requests bypass auto-promotion cooldowns but never an
  // installed state (the service guards both).
  useEffect(() => {
    if (!service) return
    return subscribeManualInstallRequests(() => {
      run(service.openManual)
    })
  }, [service, run])

  // oxlint-disable-next-line react/purity -- current time is intentionally sampled during render for the reminder gate.
  const readyToShow = service ? selectInstallReady(snapshot, Date.now()) : false

  // Auto-close: when conditions flip off (install completes, user dismisses,
  // remind-later kicks in, …) the open dialog must follow. Manual helper
  // opens are exempt: the user explicitly asked.
  const isOpen = snapshot.isOpen
  const manualOpen = snapshot.manualOpen
  useEffect(() => {
    if (!service) return
    if (!readyToShow && isOpen && !manualOpen) {
      run(service.close)
    }
  }, [service, readyToShow, isOpen, manualOpen, run])

  const open = useCallback(() => {
    if (service) run(service.open)
  }, [service, run])

  const openManual = useCallback(() => {
    if (service) run(service.openManual)
  }, [service, run])

  const close = useCallback(() => {
    if (service) run(service.close)
  }, [service, run])

  const install = useCallback(async (): Promise<
    'accepted' | 'dismissed' | 'unavailable'
  > => {
    if (!service) return 'unavailable'
    const prompt = service.takePromptForGesture()
    if (!prompt) {
      await Effect.runPromise(service.reportPromptUnavailable).catch(
        () => undefined,
      )
      return 'unavailable'
    }
    try {
      await prompt.prompt()
      const choice = await prompt.userChoice
      await Effect.runPromise(
        service.reportPromptOutcome(choice.outcome),
      ).catch(() => undefined)
      return choice.outcome
    } catch {
      // A throwing prompt (detached event, restricted storage) behaves
      // like an unavailable native path, never a crash.
      await Effect.runPromise(service.reportPromptUnavailable).catch(
        () => undefined,
      )
      return 'unavailable'
    }
  }, [service])

  const remindLater = useCallback(() => {
    if (service) run(service.remindLater)
  }, [service, run])

  const dismiss = useCallback(() => {
    if (service) run(service.dismiss)
  }, [service, run])

  return {
    guide: snapshot.guide,
    promptCaptured: snapshot.promptCaptured,
    readyToShow,
    installed: snapshot.installed,
    isOpen,
    manualOpen,
    open,
    openManual,
    close,
    remindLater,
    dismiss,
    install,
  }
}
