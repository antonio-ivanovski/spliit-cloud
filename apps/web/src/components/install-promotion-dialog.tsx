import { AppWindowMac, Menu, Share, Smartphone } from 'lucide-react'
import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'

import { useStartupTimeZoneCheck } from '@/components/account-preferences-sync'
import { isPushOnboardingActive } from '@/components/push-notification-onboarding'
import { Button } from '@/components/ui/button'
import {
  ResponsiveDialog,
  ResponsiveDialogBody,
  ResponsiveDialogContent,
  ResponsiveDialogDescription,
  ResponsiveDialogFooter,
  ResponsiveDialogHeader,
  ResponsiveDialogTitle,
} from '@/components/ui/responsive-dialog'
import type { InstallGuideId } from '@/lib/install-guidance'
import {
  INSTALL_PROMPT_TIMING,
  isPromotionBlockedByWork,
} from '@/lib/install-policy'
import { useInstallPrompt } from '@/lib/use-install-prompt'

/**
 * Auto-opening promotion dialog that nudges the user to install Spliit Cloud as
 * a PWA. Browser-adaptive content comes from the pure install guide, while a
 * live `beforeinstallprompt` capture upgrades eligible guides to a native
 * Install button.
 *
 * Persistence via localStorage: - "Not now" sets a 7-day cooldown. - "Don't ask
 * again" sets a permanent dismissal flag (auto-opened prompts only; explicit
 * menu opens hide it because the user just asked). - Successful install
 * (`appinstalled`) clears both flags.
 *
 * Esc / backdrop close count as "Not now" so an accidental dismissal does not
 * silently suppress the prompt forever.
 */
export function InstallPromotionDialog(props?: {
  /**
   * Test seam: fresh service instance per test. Production omits it and
   * resolves the page bundle (single capture owner, started in main.tsx).
   */
  readonly service?: Parameters<typeof useInstallPrompt>[0]
}) {
  const { t } = useTranslation()
  const {
    guide,
    promptCaptured,
    readyToShow,
    isOpen,
    manualOpen,
    open,
    remindLater,
    dismiss,
    install,
  } = useInstallPrompt(props?.service)
  const timeZoneCheck = useStartupTimeZoneCheck()

  // Auto-open after a successful sign-in, once the page has settled: 10s of
  // user quiet, a visible document, no unfinished-work blockers, and no other
  // onboarding dialog. Redirect landings (OAuth/magic link) satisfy the
  // redirect-finish rule because eligibility is only set across the completed
  // round-trip. The timer re-arms on every `readyToShow` transition.
  useEffect(() => {
    if (
      !readyToShow ||
      isOpen ||
      !timeZoneCheck.checked ||
      timeZoneCheck.promptActive
    )
      return
    let timer: number | undefined
    let lastActivity = Date.now()
    const onActivity = () => {
      lastActivity = Date.now()
    }
    const activityEvents = [
      'pointerdown',
      'keydown',
      'touchstart',
      'scroll',
    ] as const
    for (const type of activityEvents) {
      window.addEventListener(type, onActivity, { passive: true })
    }
    const attempt = () => {
      if (isPushOnboardingActive()) {
        timer = window.setTimeout(attempt, 500)
        return
      }
      // Never open over another dialog (release notes, timezone check, …):
      // retry until the screen is clear, mirroring UpdatesModal's deferral.
      if (document.querySelector('[role="dialog"]')) {
        timer = window.setTimeout(attempt, 500)
        return
      }
      if (document.hidden) return
      if (isPromotionBlockedByWork()) {
        timer = window.setTimeout(attempt, 5000)
        return
      }
      const quietFor = Date.now() - lastActivity
      if (quietFor < INSTALL_PROMPT_TIMING.AUTO_OPEN_QUIET_MS) {
        timer = window.setTimeout(
          attempt,
          INSTALL_PROMPT_TIMING.AUTO_OPEN_QUIET_MS - quietFor,
        )
        return
      }
      open()
    }
    const onVisible = () => {
      if (!document.hidden) attempt()
    }
    document.addEventListener('visibilitychange', onVisible)
    timer = window.setTimeout(attempt, INSTALL_PROMPT_TIMING.AUTO_OPEN_QUIET_MS)
    return () => {
      if (timer !== undefined) window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisible)
      for (const type of activityEvents) {
        window.removeEventListener(type, onActivity)
      }
    }
  }, [
    readyToShow,
    isOpen,
    open,
    timeZoneCheck.checked,
    timeZoneCheck.promptActive,
  ])

  if (!guide) return null

  const content = GUIDE_CONTENT[guide.id]
  const showNativeAction =
    guide.canUseNativePrompt &&
    (promptCaptured || guide.showNativeActionWithoutPrompt)
  const showSteps =
    content.steps.length > 0 && !(guide.canUseNativePrompt && promptCaptured)
  const showBody = Boolean(content.preambleKey) || showSteps

  return (
    <ResponsiveDialog
      open={isOpen}
      onOpenChange={(next) => {
        if (!next) {
          // Treat Esc / backdrop dismissals as "not now" so an
          // accidental close does not silence the prompt forever.
          remindLater()
        }
      }}
    >
      <ResponsiveDialogContent
        className="max-w-md"
        data-testid="install-promotion-dialog"
        // Don't autofocus the Install button on open — the focus ring looks
        // broken on a promo dialog and Enter would fire the native prompt.
        initialFocus={() => null}
      >
        <ResponsiveDialogHeader>
          <ResponsiveDialogTitle>{t(content.titleKey)}</ResponsiveDialogTitle>
          <ResponsiveDialogDescription>
            {t(content.descriptionKey)}
          </ResponsiveDialogDescription>
        </ResponsiveDialogHeader>

        {showBody ? (
          <ResponsiveDialogBody className="flex flex-col gap-3">
            {content.preambleKey ? (
              <p
                className="rounded-lg border bg-muted/30 px-3 py-2 text-sm text-muted-foreground"
                data-testid="install-promotion-preamble"
              >
                {t(content.preambleKey)}
              </p>
            ) : null}
            {showSteps ? (
              <ol className="flex flex-col gap-3 text-sm">
                {content.steps.map((step, index) => (
                  <InstallStep
                    key={step.key}
                    n={index + 1}
                    icon={<StepIcon name={step.icon} />}
                  >
                    {t(step.key)}
                  </InstallStep>
                ))}
              </ol>
            ) : null}
          </ResponsiveDialogBody>
        ) : null}

        <ResponsiveDialogFooter className="flex-col-reverse gap-2 sm:flex-row sm:items-center">
          {!manualOpen && (
            <Button
              type="button"
              variant="ghost"
              onClick={dismiss}
              data-testid="install-promotion-dismiss"
              className="w-full sm:mr-auto sm:w-auto sm:justify-start"
            >
              {t('InstallPromotion.dismiss')}
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            onClick={remindLater}
            data-testid="install-promotion-remind-later"
            className={
              manualOpen ? 'w-full sm:mr-auto sm:w-auto' : 'w-full sm:w-auto'
            }
          >
            {t('InstallPromotion.remindLater')}
          </Button>
          {showNativeAction ? (
            <Button
              type="button"
              onClick={() => {
                void install().then((outcome) => {
                  // A native dismissal cools down like "Not now".
                  if (outcome === 'dismissed') remindLater()
                })
              }}
              data-testid="install-promotion-install"
              className="w-full sm:w-auto"
            >
              {t('InstallPromotion.install')}
            </Button>
          ) : null}
        </ResponsiveDialogFooter>
      </ResponsiveDialogContent>
    </ResponsiveDialog>
  )
}

type StepIconName = 'share' | 'smartphone' | 'menu' | 'dock'
type GuideMessageKey =
  | 'InstallPromotion.ios.title'
  | 'InstallPromotion.ios.description'
  | 'InstallPromotion.ios.step1'
  | 'InstallPromotion.ios.step2'
  | 'InstallPromotion.ios.step3'
  | 'InstallPromotion.ios.modern.step1'
  | 'InstallPromotion.ios.modern.step2'
  | 'InstallPromotion.ios.modern.step3'
  | 'InstallPromotion.ios.openInSafari'
  | 'InstallPromotion.chrome.title'
  | 'InstallPromotion.chrome.description'
  | 'InstallPromotion.firefox.title'
  | 'InstallPromotion.firefox.description'
  | 'InstallPromotion.firefox.step1'
  | 'InstallPromotion.firefox.step2'
  | 'InstallPromotion.safari.title'
  | 'InstallPromotion.safari.description'
  | 'InstallPromotion.safari.step1'
  | 'InstallPromotion.safari.step2'
  | 'InstallPromotion.android.chrome.step1'
  | 'InstallPromotion.android.samsung.step1'
  | 'InstallPromotion.android.samsung.step2'
  | 'InstallPromotion.android.edge.step1'
  | 'InstallPromotion.android.opera.step1'
  | 'InstallPromotion.android.vivaldi.step1'
  | 'InstallPromotion.android.openInBrowser'

interface GuideStep {
  readonly key: GuideMessageKey
  readonly icon?: StepIconName
}

interface GuideContent {
  readonly titleKey: GuideMessageKey
  readonly descriptionKey: GuideMessageKey
  readonly preambleKey?: GuideMessageKey
  readonly steps: readonly GuideStep[]
}

const IOS_TITLE = 'InstallPromotion.ios.title'
const IOS_DESCRIPTION = 'InstallPromotion.ios.description'
const CHROME_TITLE = 'InstallPromotion.chrome.title'
const CHROME_DESCRIPTION = 'InstallPromotion.chrome.description'
const FIREFOX_TITLE = 'InstallPromotion.firefox.title'
const FIREFOX_DESCRIPTION = 'InstallPromotion.firefox.description'
const SAFARI_TITLE = 'InstallPromotion.safari.title'
const SAFARI_DESCRIPTION = 'InstallPromotion.safari.description'
const TAP_INSTALL = 'InstallPromotion.firefox.step2'

const IOS_CLASSIC_STEPS: readonly GuideStep[] = [
  { key: 'InstallPromotion.ios.step1', icon: 'share' },
  { key: 'InstallPromotion.ios.step2', icon: 'smartphone' },
  { key: 'InstallPromotion.ios.step3' },
]

const IOS_MODERN_STEPS: readonly GuideStep[] = [
  { key: 'InstallPromotion.ios.modern.step1', icon: 'share' },
  { key: 'InstallPromotion.ios.modern.step2', icon: 'smartphone' },
  { key: 'InstallPromotion.ios.modern.step3' },
]

const ANDROID_CHROME_STEPS: readonly GuideStep[] = [
  { key: 'InstallPromotion.android.chrome.step1', icon: 'menu' },
  { key: TAP_INSTALL },
]

const ANDROID_SAMSUNG_STEPS: readonly GuideStep[] = [
  { key: 'InstallPromotion.android.samsung.step1', icon: 'menu' },
  { key: 'InstallPromotion.android.samsung.step2' },
]

const ANDROID_EDGE_STEPS: readonly GuideStep[] = [
  { key: 'InstallPromotion.android.edge.step1', icon: 'menu' },
  { key: TAP_INSTALL },
]

const ANDROID_FIREFOX_STEPS: readonly GuideStep[] = [
  { key: 'InstallPromotion.firefox.step1', icon: 'menu' },
  { key: TAP_INSTALL },
]

const ANDROID_OPERA_STEPS: readonly GuideStep[] = [
  { key: 'InstallPromotion.android.opera.step1', icon: 'menu' },
]

const ANDROID_VIVALDI_STEPS: readonly GuideStep[] = [
  { key: 'InstallPromotion.android.vivaldi.step1', icon: 'menu' },
]

const SAFARI_DESKTOP_STEPS: readonly GuideStep[] = [
  { key: 'InstallPromotion.safari.step1', icon: 'dock' },
  { key: 'InstallPromotion.safari.step2' },
]

const GUIDE_CONTENT: Record<InstallGuideId, GuideContent> = {
  'ios-safari-26': {
    titleKey: IOS_TITLE,
    descriptionKey: IOS_DESCRIPTION,
    steps: IOS_MODERN_STEPS,
  },
  'ios-safari-classic': {
    titleKey: IOS_TITLE,
    descriptionKey: IOS_DESCRIPTION,
    steps: IOS_CLASSIC_STEPS,
  },
  'ios-safari-unknown': {
    titleKey: IOS_TITLE,
    descriptionKey: IOS_DESCRIPTION,
    steps: IOS_MODERN_STEPS,
  },
  'ios-open-in-safari-26': {
    titleKey: IOS_TITLE,
    descriptionKey: IOS_DESCRIPTION,
    preambleKey: 'InstallPromotion.ios.openInSafari',
    steps: IOS_MODERN_STEPS,
  },
  'ios-open-in-safari-classic': {
    titleKey: IOS_TITLE,
    descriptionKey: IOS_DESCRIPTION,
    preambleKey: 'InstallPromotion.ios.openInSafari',
    steps: IOS_CLASSIC_STEPS,
  },
  'ios-open-in-safari-unknown': {
    titleKey: IOS_TITLE,
    descriptionKey: IOS_DESCRIPTION,
    preambleKey: 'InstallPromotion.ios.openInSafari',
    steps: IOS_MODERN_STEPS,
  },
  'android-chrome': {
    titleKey: CHROME_TITLE,
    descriptionKey: CHROME_DESCRIPTION,
    steps: ANDROID_CHROME_STEPS,
  },
  'android-samsung': {
    titleKey: CHROME_TITLE,
    descriptionKey: CHROME_DESCRIPTION,
    steps: ANDROID_SAMSUNG_STEPS,
  },
  'android-edge': {
    titleKey: CHROME_TITLE,
    descriptionKey: CHROME_DESCRIPTION,
    steps: ANDROID_EDGE_STEPS,
  },
  'android-firefox': {
    titleKey: FIREFOX_TITLE,
    descriptionKey: FIREFOX_DESCRIPTION,
    steps: ANDROID_FIREFOX_STEPS,
  },
  'android-opera': {
    titleKey: CHROME_TITLE,
    descriptionKey: CHROME_DESCRIPTION,
    steps: ANDROID_OPERA_STEPS,
  },
  'android-vivaldi': {
    titleKey: CHROME_TITLE,
    descriptionKey: CHROME_DESCRIPTION,
    steps: ANDROID_VIVALDI_STEPS,
  },
  'android-generic': {
    titleKey: CHROME_TITLE,
    descriptionKey: CHROME_DESCRIPTION,
    steps: ANDROID_CHROME_STEPS,
  },
  'android-open-in-browser': {
    titleKey: CHROME_TITLE,
    descriptionKey: CHROME_DESCRIPTION,
    preambleKey: 'InstallPromotion.android.openInBrowser',
    steps: ANDROID_CHROME_STEPS,
  },
  'desktop-chromium': {
    titleKey: CHROME_TITLE,
    descriptionKey: CHROME_DESCRIPTION,
    steps: [],
  },
  'desktop-safari': {
    titleKey: SAFARI_TITLE,
    descriptionKey: SAFARI_DESCRIPTION,
    steps: SAFARI_DESKTOP_STEPS,
  },
}

function StepIcon({ name }: { name?: StepIconName }) {
  switch (name) {
    case 'share':
      return <Share className="h-4 w-4 text-primary" aria-hidden="true" />
    case 'smartphone':
      return <Smartphone className="h-4 w-4 text-primary" aria-hidden="true" />
    case 'menu':
      return <Menu className="h-4 w-4 text-primary" aria-hidden="true" />
    case 'dock':
      return (
        <AppWindowMac className="h-4 w-4 text-primary" aria-hidden="true" />
      )
    default:
      return null
  }
}

function InstallStep({
  n,
  icon,
  children,
}: {
  n: number
  icon?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <li className="flex items-start gap-3">
      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary text-xs font-semibold text-primary-foreground">
        {n}
      </span>
      <div className="flex items-start gap-2 pt-1">
        <span>{children}</span>
        {icon}
      </div>
    </li>
  )
}
