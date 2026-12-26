const GRANT_DOMAIN = 'lan-prefetch-v1:'
export const DEFAULT_LAN_PREFETCH_GRANT_TTL_SECONDS = 24 * 60 * 60

export interface LanPrefetchGrantClaims {
  downloaderId: string
  fileId: string
  exp: number
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '')
}

function base64UrlDecode(raw: string): Uint8Array<ArrayBuffer> | null {
  if (!raw || !/^[A-Za-z0-9_-]+$/u.test(raw)) return null
  const padded = raw.replace(/-/gu, '+').replace(/_/gu, '/') + '='.repeat((4 - (raw.length % 4)) % 4)
  try {
    const binary = atob(padded)
    const out = new Uint8Array(new ArrayBuffer(binary.length))
    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

async function importHmacKey(secret: string, usage: 'sign' | 'verify'): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [usage])
}

export async function resolveLanPrefetchSecret(env: {
  lanPrefetchGrantSecret?: string
  downloadResourceRefSecret: string
}): Promise<string> {
  const direct = env.lanPrefetchGrantSecret?.trim()
  if (direct) return direct
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(`${GRANT_DOMAIN}${env.downloadResourceRefSecret}`))
  return base64UrlEncode(new Uint8Array(digest))
}

export async function signLanPrefetchGrant(secret: string, claims: LanPrefetchGrantClaims): Promise<string> {
  const payloadJson = JSON.stringify({ d: claims.downloaderId, f: claims.fileId, exp: claims.exp })
  const payloadB64 = base64UrlEncode(encoder.encode(payloadJson))
  const key = await importHmacKey(secret, 'sign')
  const sigBuf = await crypto.subtle.sign('HMAC', key, encoder.encode(`${GRANT_DOMAIN}${payloadB64}`))
  const sigB64 = base64UrlEncode(new Uint8Array(sigBuf))
  return `${payloadB64}.${sigB64}`
}

export async function verifyLanPrefetchGrant(
  secret: string,
  token: string,
  expected: { downloaderId: string; fileId: string; nowSec?: number },
): Promise<boolean> {
  if (!secret || typeof token !== 'string') return false
  const dot = token.indexOf('.')
  if (dot <= 0 || dot !== token.lastIndexOf('.')) return false
  const payloadB64 = token.slice(0, dot)
  const sigB64 = token.slice(dot + 1)
  const sigBytes = base64UrlDecode(sigB64)
  if (sigBytes?.length !== 32) return false

  // Constant-time HMAC verification BEFORE parsing untrusted JSON payload.
  const key = await importHmacKey(secret, 'verify')
  const validSig = await crypto.subtle.verify('HMAC', key, sigBytes, encoder.encode(`${GRANT_DOMAIN}${payloadB64}`))
  if (!validSig) return false

  const payloadBytes = base64UrlDecode(payloadB64)
  if (!payloadBytes) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(decoder.decode(payloadBytes))
  } catch {
    return false
  }
  if (!parsed || typeof parsed !== 'object') return false
  const record = parsed as { d?: unknown; f?: unknown; exp?: unknown }
  const nowSec = expected.nowSec ?? Math.floor(Date.now() / 1000)
  return (
    record.d === expected.downloaderId &&
    record.f === expected.fileId &&
    typeof record.exp === 'number' &&
    Number.isFinite(record.exp) &&
    record.exp > nowSec
  )
}
