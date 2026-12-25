import ipaddr from 'ipaddr.js'

export interface ClientNetwork {
  ip: string
  country: string
}

export interface IpAttestation {
  sub: string
  ip: string
  country: string
  ts: number
  sig: string
}

export interface NodeNetworkSnapshot {
  ipv4?: ClientNetwork | null
  ipv6?: ClientNetwork | null
}

const REQUEST_MAX_SKEW_SECONDS = 60
const ATTEST_MAX_SKEW_SECONDS = 600
const MIN_SECRET_LENGTH = 16
const MIN_LAN_PORT = 1024
const MAX_LAN_PORT = 65_535
const LAN_STREAM_PREFIX = '/lan/v1/stream/'

export function parseLanSecrets(raw?: string): string[] {
  if (!raw) return []
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length >= MIN_SECRET_LENGTH)
}

function toBase64Url(buffer: ArrayBuffer): string {
  let binary = ''
  for (const byte of new Uint8Array(buffer)) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

function timingSafeEqualString(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

async function hmacBase64Url(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder()
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message))
  return toBase64Url(sig)
}

async function verifySignature(secrets: readonly string[], message: string, sig: string): Promise<boolean> {
  if (!sig || secrets.length === 0) return false
  for (const secret of secrets) {
    const expected = await hmacBase64Url(secret, message)
    if (timingSafeEqualString(expected, sig)) return true
  }
  return false
}

export async function extractClientNetwork(
  request: Request,
  rawSecret?: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<ClientNetwork | null> {
  const secrets = parseLanSecrets(rawSecret)
  const signedIp = request.headers.get('X-Airtrove-Client-IP')?.trim()
  const signedTsRaw = request.headers.get('X-Airtrove-Client-Ts')?.trim()
  const signedSig = request.headers.get('X-Airtrove-Client-Sig')?.trim()
  if (signedIp || signedTsRaw || signedSig) {
    if (secrets.length === 0 || !signedIp || !signedTsRaw || !signedSig) return null
    if (!/^\d+$/.test(signedTsRaw)) return null
    const ts = Number(signedTsRaw)
    if (!Number.isSafeInteger(ts) || Math.abs(nowSec - ts) > REQUEST_MAX_SKEW_SECONDS) return null
    const country = (request.headers.get('X-Airtrove-Client-Country') ?? '').trim().toUpperCase()
    const valid = await verifySignature(secrets, `req:${signedIp}|${country}|${ts}`, signedSig)
    if (!valid) {
      console.warn(JSON.stringify({ event: 'lan.client_ip.invalid_signature' }))
      return null
    }
    return { ip: signedIp, country }
  }

  const directIp = request.headers.get('CF-Connecting-IP')?.trim()
  if (!directIp) return null
  const cfCountry = (request as Request & { cf?: { country?: unknown } }).cf?.country
  const country = (typeof cfCountry === 'string' && cfCountry ? cfCountry : (request.headers.get('CF-IPCountry') ?? ''))
    .trim()
    .toUpperCase()
  return { ip: directIp, country }
}

export async function verifyIpAttestation(
  input: unknown,
  expectedSub: string,
  rawSecret?: string,
  nowSec = Math.floor(Date.now() / 1000),
): Promise<ClientNetwork | null> {
  if (!input || typeof input !== 'object') return null
  const secrets = parseLanSecrets(rawSecret)
  if (secrets.length === 0) return null
  const record = input as Partial<IpAttestation>
  if (
    typeof record.sub !== 'string' ||
    record.sub !== expectedSub ||
    typeof record.ip !== 'string' ||
    !record.ip.trim() ||
    typeof record.country !== 'string' ||
    typeof record.ts !== 'number' ||
    !Number.isSafeInteger(record.ts) ||
    typeof record.sig !== 'string' ||
    !record.sig
  ) {
    return null
  }
  if (Math.abs(nowSec - record.ts) > ATTEST_MAX_SKEW_SECONDS) return null
  const ip = record.ip.trim()
  const country = record.country.trim().toUpperCase()
  const valid = await verifySignature(secrets, `attest:${record.sub}|${ip}|${country}|${record.ts}`, record.sig)
  return valid ? { ip, country } : null
}

type NormalizedIp = { family: 'ipv4'; canonical: string } | { family: 'ipv6'; prefix64: string }

export function normalizePublicIp(rawIp: string): NormalizedIp | null {
  const trimmed = rawIp.trim()
  if (!trimmed || !ipaddr.isValid(trimmed)) return null
  try {
    const parsed = ipaddr.process(trimmed)
    if (parsed.kind() === 'ipv4') {
      if (parsed.range() !== 'unicast') return null
      return { family: 'ipv4', canonical: parsed.toString() }
    }
    if (parsed.range() !== 'unicast') return null
    const parts = (parsed as ipaddr.IPv6).parts
    const prefix64 = parts
      .slice(0, 4)
      .map((part) => part.toString(16).padStart(4, '0'))
      .join(':')
    return { family: 'ipv6', prefix64 }
  } catch {
    return null
  }
}

export function isSameHomeNetwork(
  client: ClientNetwork | null | undefined,
  node: NodeNetworkSnapshot | null | undefined,
  options: { allowIpv4: boolean },
): boolean {
  if (!client || !node || client.country !== 'CN') return false
  const parsedClient = normalizePublicIp(client.ip)
  if (!parsedClient) return false

  if (parsedClient.family === 'ipv6') {
    if (node.ipv6?.country !== 'CN') return false
    const parsedNode = normalizePublicIp(node.ipv6.ip)
    return parsedNode?.family === 'ipv6' && parsedNode.prefix64 === parsedClient.prefix64
  }

  if (!options.allowIpv4) return false
  if (node.ipv4?.country !== 'CN') return false
  const parsedNode = normalizePublicIp(node.ipv4.ip)
  return parsedNode?.family === 'ipv4' && parsedNode.canonical === parsedClient.canonical
}

const LAN_STREAM_PATH_PATTERN = /^\/lan\/v1\/stream\/[A-Za-z0-9._-]+(?:\/[^/\\]+)?$/
const UNSAFE_ENCODED_PATH_PATTERN = /%(?:2e|2f|5c)/i

export function validateLanStreamUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return null
  }
  if (parsed.protocol !== 'http:') return null
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null
  if (!parsed.pathname.startsWith(LAN_STREAM_PREFIX) || parsed.pathname.length <= LAN_STREAM_PREFIX.length) {
    return null
  }
  if (!LAN_STREAM_PATH_PATTERN.test(parsed.pathname) || UNSAFE_ENCODED_PATH_PATTERN.test(parsed.pathname)) {
    return null
  }
  const segments = parsed.pathname.split('/')
  if (segments.some((seg) => seg === '.' || seg === '..')) return null
  if (!/^\d+$/.test(parsed.port)) return null
  const port = Number(parsed.port)
  if (!Number.isSafeInteger(port) || port < MIN_LAN_PORT || port > MAX_LAN_PORT) return null
  if (!ipaddr.IPv4.isValid(parsed.hostname)) return null
  const addr = ipaddr.IPv4.parse(parsed.hostname)
  if (addr.range() !== 'private') return null
  return parsed.href
}
