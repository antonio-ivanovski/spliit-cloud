import { describe, expect, it } from 'vitest'

import { detectInstallGuide } from './install-guidance'

const IPHONE_15_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 15_8 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.6 Mobile/15E148 Safari/604.1'
const IPHONE_18_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1'
const IPHONE_26_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1'
const IPHONE_27_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.0 Mobile/15E148 Safari/604.1'
const IPAD_26_DESKTOP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15'
const IPHONE_CHROME_18_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.6723.90 Mobile/15E148 Safari/604.1'
const IPHONE_CHROME_26_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.6723.90 Mobile/15E148 Safari/604.1'
const IPAD_CHROME_UNKNOWN_VERSION_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0.6723.90 Mobile/15E148 Safari/604.1'
const IPHONE_INSTAGRAM_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 292.0.0.22.99 (iPhone14,5; iOS 18_6; en_US)'
const IPHONE_WKWEBVIEW_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'
const IPHONE_UNKNOWN_VERSION_SAFARI_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Safari/604.1'
const ANDROID_CHROME_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36'
const ANDROID_EDGE_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36 EdgA/120.0.0.0'
const ANDROID_SAMSUNG_UA =
  'Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36'
const ANDROID_FIREFOX_UA =
  'Mozilla/5.0 (Android 14; Mobile; rv:121.0) Gecko/121.0 Firefox/121.0'
const ANDROID_OPERA_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36 OPR/80.0.0.0'
const ANDROID_VIVALDI_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36 Vivaldi/6.8'
const ANDROID_DUCKDUCKGO_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36 DuckDuckGo/5'
const ANDROID_WEBVIEW_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/AP2A.240805.005; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36'
const ANDROID_FACEBOOK_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36 [FB_IAB/FB4A;FBAV/440.0.0.30.106;]'
const ANDROID_UNKNOWN_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36'
const ANDROID_GENERIC_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36'
const DESKTOP_CHROME_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'
const DESKTOP_EDGE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 Edg/126.0'
const DESKTOP_OPERA_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 OPR/112.0'
const DESKTOP_FIREFOX_UA =
  'Mozilla/5.0 (X11; Linux x86_64; rv:121.0) Gecko/20100101 Firefox/121.0'
const SAFARI_DESKTOP_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.4 Safari/605.1.15'

describe('detectInstallGuide', () => {
  it('selects iOS Safari steps by version and iPadOS desktop UA', () => {
    expect(
      detectInstallGuide({ userAgent: IPHONE_15_UA, maxTouchPoints: 5 })?.id,
    ).toBe('ios-safari-classic')
    expect(
      detectInstallGuide({ userAgent: IPHONE_18_UA, maxTouchPoints: 5 })?.id,
    ).toBe('ios-safari-classic')
    expect(
      detectInstallGuide({ userAgent: IPHONE_26_UA, maxTouchPoints: 5 })?.id,
    ).toBe('ios-safari-26')
    expect(
      detectInstallGuide({ userAgent: IPHONE_27_UA, maxTouchPoints: 5 })?.id,
    ).toBe('ios-safari-26')
    expect(
      detectInstallGuide({ userAgent: IPAD_26_DESKTOP_UA, maxTouchPoints: 5 })
        ?.id,
    ).toBe('ios-safari-26')
    expect(
      detectInstallGuide({
        userAgent: IPHONE_UNKNOWN_VERSION_SAFARI_UA,
        maxTouchPoints: 5,
      })?.id,
    ).toBe('ios-safari-unknown')
  })

  it('treats a Macintosh UA without touch points as desktop Safari', () => {
    expect(
      detectInstallGuide({ userAgent: SAFARI_DESKTOP_UA, maxTouchPoints: 0 })
        ?.id,
    ).toBe('desktop-safari')
  })

  it('routes iOS third-party browsers, in-app browsers and WebViews through Safari', () => {
    expect(
      detectInstallGuide({ userAgent: IPHONE_CHROME_18_UA, maxTouchPoints: 5 })
        ?.id,
    ).toBe('ios-open-in-safari-classic')
    expect(
      detectInstallGuide({ userAgent: IPHONE_CHROME_26_UA, maxTouchPoints: 5 })
        ?.id,
    ).toBe('ios-open-in-safari-26')
    expect(
      detectInstallGuide({
        userAgent: IPAD_CHROME_UNKNOWN_VERSION_UA,
        maxTouchPoints: 5,
      })?.id,
    ).toBe('ios-open-in-safari-unknown')
    expect(
      detectInstallGuide({ userAgent: IPHONE_INSTAGRAM_UA, maxTouchPoints: 5 })
        ?.id,
    ).toBe('ios-open-in-safari-classic')
    expect(
      detectInstallGuide({ userAgent: IPHONE_WKWEBVIEW_UA, maxTouchPoints: 5 })
        ?.id,
    ).toBe('ios-open-in-safari-classic')
  })

  it('selects Android browser-specific guides', () => {
    expect(detectInstallGuide({ userAgent: ANDROID_CHROME_UA })?.id).toBe(
      'android-chrome',
    )
    expect(detectInstallGuide({ userAgent: ANDROID_EDGE_UA })?.id).toBe(
      'android-edge',
    )
    expect(detectInstallGuide({ userAgent: ANDROID_SAMSUNG_UA })?.id).toBe(
      'android-samsung',
    )
    expect(detectInstallGuide({ userAgent: ANDROID_FIREFOX_UA })?.id).toBe(
      'android-firefox',
    )
    expect(detectInstallGuide({ userAgent: ANDROID_OPERA_UA })?.id).toBe(
      'android-opera',
    )
    expect(detectInstallGuide({ userAgent: ANDROID_VIVALDI_UA })?.id).toBe(
      'android-vivaldi',
    )
    expect(detectInstallGuide({ userAgent: ANDROID_DUCKDUCKGO_UA })?.id).toBe(
      'android-generic',
    )
    expect(detectInstallGuide({ userAgent: ANDROID_UNKNOWN_UA })?.id).toBe(
      'android-generic',
    )
  })

  it('detects Android WebViews and in-app browsers as open-in-browser', () => {
    expect(detectInstallGuide({ userAgent: ANDROID_WEBVIEW_UA })?.id).toBe(
      'android-open-in-browser',
    )
    expect(detectInstallGuide({ userAgent: ANDROID_FACEBOOK_UA })?.id).toBe(
      'android-open-in-browser',
    )
  })

  it('uses synchronous userAgentData hints only on Android', () => {
    expect(
      detectInstallGuide({
        userAgent: ANDROID_GENERIC_UA,
        uaPlatform: 'Android',
        uaBrands: ['Samsung Internet'],
      })?.id,
    ).toBe('android-samsung')
    expect(
      detectInstallGuide({
        userAgent: ANDROID_GENERIC_UA,
        uaPlatform: 'Android',
        uaBrands: ['Android WebView'],
      })?.id,
    ).toBe('android-open-in-browser')
    expect(
      detectInstallGuide({
        userAgent: DESKTOP_CHROME_UA,
        uaPlatform: 'Windows',
        uaBrands: ['Microsoft Edge'],
      })?.id,
    ).toBe('desktop-chromium')
  })

  it('keeps desktop browsers out of Android guides', () => {
    expect(detectInstallGuide({ userAgent: DESKTOP_CHROME_UA })?.id).toBe(
      'desktop-chromium',
    )
    expect(detectInstallGuide({ userAgent: DESKTOP_EDGE_UA })?.id).toBe(
      'desktop-chromium',
    )
    expect(detectInstallGuide({ userAgent: DESKTOP_OPERA_UA })?.id).toBe(
      'desktop-chromium',
    )
    expect(detectInstallGuide({ userAgent: DESKTOP_FIREFOX_UA })).toBeNull()
  })

  it('returns null for empty or unsupported user agents', () => {
    expect(detectInstallGuide({ userAgent: '' })).toBeNull()
    expect(
      detectInstallGuide({ userAgent: 'Mozilla/5.0 (Unknown) Gecko/20100101' }),
    ).toBeNull()
  })

  it('exposes the capabilities consumed by the install service', () => {
    const chrome = detectInstallGuide({ userAgent: ANDROID_CHROME_UA })
    expect(chrome).toMatchObject({
      canUseNativePrompt: true,
      autoOpenWithoutPrompt: true,
      autoPromote: true,
      showNativeActionWithoutPrompt: false,
    })
    expect(detectInstallGuide({ userAgent: ANDROID_SAMSUNG_UA })).toMatchObject(
      {
        canUseNativePrompt: false,
        autoPromote: true,
      },
    )
    expect(
      detectInstallGuide({ userAgent: ANDROID_FACEBOOK_UA }),
    ).toMatchObject({
      autoPromote: false,
    })
    expect(
      detectInstallGuide({ userAgent: IPHONE_INSTAGRAM_UA, maxTouchPoints: 5 }),
    ).toMatchObject({
      autoPromote: false,
    })
    expect(detectInstallGuide({ userAgent: DESKTOP_CHROME_UA })).toMatchObject({
      canUseNativePrompt: true,
      autoOpenWithoutPrompt: false,
      showNativeActionWithoutPrompt: true,
    })
  })
})
