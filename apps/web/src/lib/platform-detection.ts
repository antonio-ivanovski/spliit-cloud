export interface IosVersion {
  readonly major: number
  readonly minor: number
}

/**
 * IOS/iPadOS detection, including iPadOS 13+ desktop-class user agents, which
 * report `Macintosh` while exposing touch points.
 */
export function isIosUserAgent(userAgent: string, maxTouchPoints = 0): boolean {
  return (
    /iPad|iPhone|iPod/i.test(userAgent) ||
    (/Macintosh/i.test(userAgent) && maxTouchPoints > 1)
  )
}

/**
 * Best-effort iOS/iPadOS major/minor version. iPhone/iPad UAs carry `CPU iPhone
 * OS 17_0` / `CPU OS 17_0`; iPadOS desktop-class UAs carry `Version/17.0`
 * instead. Returns null when the version is not exposed.
 */
export function parseIosVersion(
  userAgent: string,
  maxTouchPoints = 0,
): IosVersion | null {
  if (!isIosUserAgent(userAgent, maxTouchPoints)) return null

  const cpuOs = /CPU (?:iPhone )?OS (\d+)[_.](\d+)/i.exec(userAgent)
  if (cpuOs) {
    return { major: Number(cpuOs[1]), minor: Number(cpuOs[2]) }
  }

  const version = /Version\/(\d+)(?:\.(\d+))?/i.exec(userAgent)
  if (version) {
    return { major: Number(version[1]), minor: Number(version[2] ?? 0) }
  }

  return null
}

/**
 * Android platform detection. `uaPlatform` comes from the synchronous
 * low-entropy `navigator.userAgentData.platform` hint when available.
 */
export function isAndroidPlatform(
  userAgent: string,
  uaPlatform?: string,
): boolean {
  return /Android/i.test(userAgent) || uaPlatform === 'Android'
}
