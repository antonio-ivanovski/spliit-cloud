import {
  isAndroidPlatform,
  isIosUserAgent,
  parseIosVersion,
} from '@/lib/platform-detection'

/**
 * Best-effort install guidance selection.
 *
 * Pure UA/OS parsing only: no DOM listeners or persistence. The install service
 * combines the resulting guide with runtime `beforeinstallprompt` capture and
 * OAuth/eligibility state.
 */

export type InstallGuideId =
  | 'ios-safari-26'
  | 'ios-safari-classic'
  | 'ios-safari-unknown'
  | 'ios-open-in-safari-26'
  | 'ios-open-in-safari-classic'
  | 'ios-open-in-safari-unknown'
  | 'android-chrome'
  | 'android-samsung'
  | 'android-edge'
  | 'android-firefox'
  | 'android-opera'
  | 'android-vivaldi'
  | 'android-generic'
  | 'android-open-in-browser'
  | 'desktop-chromium'
  | 'desktop-safari'

export interface InstallGuide {
  readonly id: InstallGuideId
  readonly platform: 'ios' | 'android' | 'desktop'
  /**
   * The browser can expose a native install prompt through
   * `beforeinstallprompt`.
   */
  readonly canUseNativePrompt: boolean
  /**
   * Auto-open may happen before a native prompt is captured (manual guide
   * exists).
   */
  readonly autoOpenWithoutPrompt: boolean
  /** Whether eligibility alone may auto-open the promotion dialog. */
  readonly autoPromote: boolean
  /**
   * Preserve the historical desktop Chromium action: show its native Install
   * action even when no deferred prompt was captured. Mobile guides fall back
   * to their manual steps instead.
   */
  readonly showNativeActionWithoutPrompt: boolean
}

export interface InstallEnvironment {
  readonly userAgent: string
  readonly maxTouchPoints?: number
  readonly uaBrands?: readonly string[]
  readonly uaPlatform?: string
}

const IN_APP_TOKENS =
  /FBAN|FBAV|FB_IAB|Instagram|TikTok|musical_ly|BytedanceWebview|Line\/|MicroMessenger|Snapchat|Twitter|LinkedInApp|GSA\/|Pinterest|Reddit|WhatsApp|Viber|Telegram/i

const IOS_NON_SAFARI_BROWSER =
  /CriOS|FxiOS|EdgiOS|OPiOS|DuckDuckGo|Orion|Brave|Vivaldi|YaBrowser/i

const ANDROID_WEBVIEW = /(?:^|[;(\s])wv(?:[;)\s]|$)/i

function makeGuide(
  id: InstallGuideId,
  platform: InstallGuide['platform'],
  capabilities: Partial<
    Pick<
      InstallGuide,
      | 'canUseNativePrompt'
      | 'autoOpenWithoutPrompt'
      | 'autoPromote'
      | 'showNativeActionWithoutPrompt'
    >
  > = {},
): InstallGuide {
  return {
    id,
    platform,
    canUseNativePrompt: capabilities.canUseNativePrompt ?? false,
    autoOpenWithoutPrompt: capabilities.autoOpenWithoutPrompt ?? true,
    autoPromote: capabilities.autoPromote ?? true,
    showNativeActionWithoutPrompt:
      capabilities.showNativeActionWithoutPrompt ?? false,
  }
}

const GUIDES: Record<InstallGuideId, InstallGuide> = {
  'ios-safari-26': makeGuide('ios-safari-26', 'ios'),
  'ios-safari-classic': makeGuide('ios-safari-classic', 'ios'),
  'ios-safari-unknown': makeGuide('ios-safari-unknown', 'ios'),
  'ios-open-in-safari-26': makeGuide('ios-open-in-safari-26', 'ios', {
    autoPromote: false,
  }),
  'ios-open-in-safari-classic': makeGuide('ios-open-in-safari-classic', 'ios', {
    autoPromote: false,
  }),
  'ios-open-in-safari-unknown': makeGuide('ios-open-in-safari-unknown', 'ios', {
    autoPromote: false,
  }),
  'android-chrome': makeGuide('android-chrome', 'android', {
    canUseNativePrompt: true,
    autoOpenWithoutPrompt: true,
  }),
  'android-samsung': makeGuide('android-samsung', 'android'),
  'android-edge': makeGuide('android-edge', 'android'),
  'android-firefox': makeGuide('android-firefox', 'android'),
  'android-opera': makeGuide('android-opera', 'android'),
  'android-vivaldi': makeGuide('android-vivaldi', 'android'),
  'android-generic': makeGuide('android-generic', 'android'),
  'android-open-in-browser': makeGuide('android-open-in-browser', 'android', {
    autoPromote: false,
  }),
  'desktop-chromium': makeGuide('desktop-chromium', 'desktop', {
    canUseNativePrompt: true,
    autoOpenWithoutPrompt: false,
    showNativeActionWithoutPrompt: true,
  }),
  'desktop-safari': makeGuide('desktop-safari', 'desktop'),
}

function resolveIosGuide(
  userAgent: string,
  maxTouchPoints: number,
): InstallGuide {
  const version = parseIosVersion(userAgent, maxTouchPoints)
  const variant =
    version === null ? 'unknown' : version.major >= 26 ? '26' : 'classic'
  const isSafari =
    /Safari\//i.test(userAgent) &&
    !IN_APP_TOKENS.test(userAgent) &&
    !IOS_NON_SAFARI_BROWSER.test(userAgent)

  if (isSafari) return GUIDES[`ios-safari-${variant}`]
  return GUIDES[`ios-open-in-safari-${variant}`]
}

function resolveAndroidGuide(
  userAgent: string,
  brands: readonly string[],
): InstallGuide {
  const brandText = brands.join(' ')

  if (IN_APP_TOKENS.test(userAgent) || /Android WebView/i.test(brandText)) {
    return GUIDES['android-open-in-browser']
  }
  if (/DuckDuckGo/i.test(userAgent) || /DuckDuckGo/i.test(brandText)) {
    return GUIDES['android-generic']
  }
  if (
    /SamsungBrowser/i.test(userAgent) ||
    /Samsung Internet/i.test(brandText)
  ) {
    return GUIDES['android-samsung']
  }
  if (/Firefox\//i.test(userAgent)) return GUIDES['android-firefox']
  if (/EdgA\//i.test(userAgent) || /Microsoft Edge/i.test(brandText)) {
    return GUIDES['android-edge']
  }
  if (/\bOPR\//i.test(userAgent) || /Opera/i.test(brandText)) {
    return GUIDES['android-opera']
  }
  if (/Vivaldi/i.test(userAgent) || /Vivaldi/i.test(brandText)) {
    return GUIDES['android-vivaldi']
  }
  if (ANDROID_WEBVIEW.test(userAgent)) {
    return GUIDES['android-open-in-browser']
  }
  if (
    /\b(?:Chrome|Chromium)\//i.test(userAgent) ||
    /Chrome|Chromium|Brave/i.test(brandText)
  ) {
    return GUIDES['android-chrome']
  }
  return GUIDES['android-generic']
}

function resolveDesktopGuide(
  userAgent: string,
  brands: readonly string[],
): InstallGuide | null {
  const isFirefox = /Firefox\//i.test(userAgent)
  const isSafari =
    /Safari\//i.test(userAgent) &&
    !/Chrome|Chromium|Edg|OPR|Firefox|Vivaldi/i.test(userAgent)

  if (isSafari) return GUIDES['desktop-safari']
  if (isFirefox) return null

  const brandText = brands.join(' ')
  if (
    /Chrome|Chromium|Edg|OPR|Brave|Vivaldi/i.test(userAgent) ||
    /Chrome|Chromium|Edge|Opera|Brave|Vivaldi/i.test(brandText)
  ) {
    return GUIDES['desktop-chromium']
  }
  return null
}

export function detectInstallGuide(
  environment: InstallEnvironment,
): InstallGuide | null {
  const userAgent = environment.userAgent ?? ''
  if (!userAgent.trim()) return null

  const maxTouchPoints = environment.maxTouchPoints ?? 0
  const brands = environment.uaBrands ?? []

  if (isIosUserAgent(userAgent, maxTouchPoints)) {
    return resolveIosGuide(userAgent, maxTouchPoints)
  }
  if (isAndroidPlatform(userAgent, environment.uaPlatform)) {
    return resolveAndroidGuide(userAgent, brands)
  }
  return resolveDesktopGuide(userAgent, brands)
}
