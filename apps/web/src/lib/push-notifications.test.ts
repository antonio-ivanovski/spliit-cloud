import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  getPushRegistration,
  getPushSubscription,
  isIosHomeScreenRequired,
  subscribeToPush,
} from './push-notifications'

function stubPushEnv(options?: {
  getRegistration?: () => Promise<unknown>
  permission?: NotificationPermission
}) {
  const notification = {
    requestPermission: vi
      .fn()
      .mockResolvedValue(options?.permission ?? 'granted'),
  }
  vi.stubGlobal('window', {
    isSecureContext: true,
    PushManager: class {},
    Notification: notification,
  })
  vi.stubGlobal('Notification', notification)
  vi.stubGlobal('navigator', {
    userAgent: 'vitest',
    serviceWorker: {
      getRegistration: options?.getRegistration ?? (async () => undefined),
    },
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('getPushSubscription', () => {
  it('returns null when push is unsupported', async () => {
    await expect(getPushSubscription()).resolves.toBeNull()
  })

  it('returns null when no service worker is registered', async () => {
    stubPushEnv()
    await expect(getPushSubscription()).resolves.toBeNull()
  })

  it('returns the subscription when a worker is registered', async () => {
    const subscription = { endpoint: 'https://push.example/sub' }
    stubPushEnv({
      getRegistration: async () => ({
        pushManager: { getSubscription: async () => subscription },
      }),
    })
    await expect(getPushSubscription()).resolves.toBe(subscription)
  })
})

describe('getPushRegistration', () => {
  it('returns null when push is unsupported', async () => {
    await expect(getPushRegistration()).resolves.toBeNull()
  })

  it('returns null without waiting when no worker is registered', async () => {
    stubPushEnv()
    await expect(getPushRegistration()).resolves.toBeNull()
  })

  it('returns the registration when a worker is registered', async () => {
    const registration = { scope: '/test' }
    stubPushEnv({
      getRegistration: async () => registration,
    })
    await expect(getPushRegistration()).resolves.toBe(registration)
  })
})

describe('subscribeToPush', () => {
  it('throws a clear error instead of hanging without a worker', async () => {
    stubPushEnv()
    await expect(subscribeToPush('key')).rejects.toThrow(
      'Push notifications are unsupported',
    )
  })

  it('throws when push is unsupported', async () => {
    await expect(subscribeToPush('key')).rejects.toThrow(
      'Push notifications are unsupported',
    )
  })
})

function stubIosEnv(options: {
  userAgent: string
  maxTouchPoints?: number
  standalone?: boolean
  displayMode?: 'browser' | 'standalone'
}) {
  vi.stubGlobal('window', {
    matchMedia: (query: string) => ({
      matches:
        query === '(display-mode: standalone)' &&
        options.displayMode === 'standalone',
    }),
  })
  vi.stubGlobal('navigator', {
    userAgent: options.userAgent,
    maxTouchPoints: options.maxTouchPoints ?? 0,
    standalone: options.standalone ?? false,
  })
}

describe('isIosHomeScreenRequired', () => {
  const IPHONE_UA =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 18_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.6 Mobile/15E148 Safari/604.1'
  const IPAD_DESKTOP_UA =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15'

  it('requires a Home Screen app on iPhone Safari', () => {
    stubIosEnv({ userAgent: IPHONE_UA, maxTouchPoints: 5 })
    expect(isIosHomeScreenRequired()).toBe(true)
  })

  it('recognizes iPadOS desktop-class user agents', () => {
    stubIosEnv({ userAgent: IPAD_DESKTOP_UA, maxTouchPoints: 5 })
    expect(isIosHomeScreenRequired()).toBe(true)
  })

  it('is satisfied when launched standalone', () => {
    stubIosEnv({
      userAgent: IPHONE_UA,
      maxTouchPoints: 5,
      displayMode: 'standalone',
    })
    expect(isIosHomeScreenRequired()).toBe(false)
  })

  it('does not require a Home Screen app on desktop', () => {
    stubIosEnv({ userAgent: IPAD_DESKTOP_UA, maxTouchPoints: 0 })
    expect(isIosHomeScreenRequired()).toBe(false)
  })
})
