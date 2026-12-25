import { createHmac } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  extractClientNetwork,
  isSameHomeNetwork,
  normalizePublicIp,
  validateLanStreamUrl,
  verifyIpAttestation,
} from './client-network'

const SECRET_A = '0123456789abcdef0123456789abcdef'
const SECRET_B = 'fedcba9876543210fedcba9876543210'
const SUB = '01955b30-1111-7111-8111-111111111111:01955b30-2222-7222-8222-222222222222'

function sign(secret: string, message: string): string {
  return createHmac('sha256', secret).update(message).digest('base64url')
}

describe('client-network', () => {
  it('verifies signed forwarded client headers and supports dual-secret rotation', async () => {
    const now = 1_798_207_000
    const req = new Request('https://vplay.test/jellyfin/Videos/1/stream.mp4', {
      headers: {
        'X-Airtrove-Client-IP': '203.0.113.10',
        'X-Airtrove-Client-Country': 'cn',
        'X-Airtrove-Client-Ts': String(now - 5),
        'X-Airtrove-Client-Sig': sign(SECRET_B, `req:203.0.113.10|CN|${now - 5}`),
      },
    })
    await expect(extractClientNetwork(req, `${SECRET_A},${SECRET_B}`, now)).resolves.toEqual({
      ip: '203.0.113.10',
      country: 'CN',
    })
  })

  it('rejects forged or expired forwarded headers and falls back to CF headers when direct', async () => {
    const now = 1_798_207_000
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const forged = new Request('https://vplay.test/jellyfin/Videos/1/stream.mp4', {
        headers: {
          'CF-Connecting-IP': '203.0.113.10',
          'X-Airtrove-Client-IP': '1.1.1.1',
          'X-Airtrove-Client-Country': 'CN',
          'X-Airtrove-Client-Ts': String(now),
          'X-Airtrove-Client-Sig': 'bad',
        },
      })
      await expect(extractClientNetwork(forged, SECRET_A, now)).resolves.toBeNull()

      const expired = new Request('https://vplay.test/jellyfin/Videos/1/stream.mp4', {
        headers: {
          'X-Airtrove-Client-IP': '203.0.113.10',
          'X-Airtrove-Client-Country': 'CN',
          'X-Airtrove-Client-Ts': String(now - 120),
          'X-Airtrove-Client-Sig': sign(SECRET_A, `req:203.0.113.10|CN|${now - 120}`),
        },
      })
      await expect(extractClientNetwork(expired, SECRET_A, now)).resolves.toBeNull()
    } finally {
      warn.mockRestore()
    }

    const direct = new Request('https://vplay.test/jellyfin/Videos/1/stream.mp4', {
      headers: { 'CF-Connecting-IP': '203.0.113.10', 'CF-IPCountry': 'CN' },
    })
    await expect(extractClientNetwork(direct, SECRET_A, now)).resolves.toEqual({
      ip: '203.0.113.10',
      country: 'CN',
    })
  })

  it('verifies node IP attestation bound to sub and rejects cross-node replay', async () => {
    const now = 1_798_207_000
    const valid = {
      sub: SUB,
      ip: '240e:390:1234:5678::1',
      country: 'CN',
      ts: now - 30,
      sig: sign(SECRET_A, `attest:${SUB}|240e:390:1234:5678::1|CN|${now - 30}`),
    }
    await expect(verifyIpAttestation(valid, SUB, SECRET_A, now)).resolves.toEqual({
      ip: '240e:390:1234:5678::1',
      country: 'CN',
    })
    await expect(verifyIpAttestation(valid, 'other:node', SECRET_A, now)).resolves.toBeNull()
    await expect(verifyIpAttestation(valid, SUB, SECRET_A, now + 700)).resolves.toBeNull()
  })

  it('matches same CN home network via IPv6 /64 prefix or IPv4 exact, rejecting /56 neighbors and non-CN', () => {
    const node = {
      ipv4: { ip: '114.114.114.10', country: 'CN' },
      ipv6: { ip: '240e:390:1234:5678:1111:2222:3333:4444', country: 'CN' },
    }
    // Same IPv6 /64 SLAAC subnet
    expect(
      isSameHomeNetwork({ ip: '240e:390:1234:5678:aaaa:bbbb:cccc:dddd', country: 'CN' }, node, { allowIpv4: false }),
    ).toBe(true)
    // Neighbor in same /56 but different /64 must NOT match
    expect(
      isSameHomeNetwork({ ip: '240e:390:1234:5679:aaaa:bbbb:cccc:dddd', country: 'CN' }, node, { allowIpv4: true }),
    ).toBe(false)
    // IPv4 exact + IPv4-mapped IPv6
    expect(isSameHomeNetwork({ ip: '::ffff:114.114.114.10', country: 'CN' }, node, { allowIpv4: true })).toBe(true)
    expect(isSameHomeNetwork({ ip: '114.114.114.10', country: 'CN' }, node, { allowIpv4: false })).toBe(false)
    // Non-CN proxy exit must never match even with identical IP
    expect(
      isSameHomeNetwork(
        { ip: '1.1.1.1', country: 'SG' },
        { ipv4: { ip: '1.1.1.1', country: 'SG' } },
        { allowIpv4: true },
      ),
    ).toBe(false)
    // Private/CGNAT/reserved public IPs rejected
    expect(normalizePublicIp('192.168.1.10')).toBeNull()
    expect(normalizePublicIp('100.64.0.1')).toBeNull()
    expect(normalizePublicIp('203.0.113.10')).toBeNull()
  })

  it('validates LAN stream URLs strictly to RFC1918 IPv4 literals and /lan/v1/stream/', () => {
    expect(validateLanStreamUrl('http://192.168.1.100:18920/lan/v1/stream/tok.sig/movie.mp4')).toBe(
      'http://192.168.1.100:18920/lan/v1/stream/tok.sig/movie.mp4',
    )
    expect(validateLanStreamUrl('http://10.0.0.5:8080/lan/v1/stream/tok')).toBe('http://10.0.0.5:8080/lan/v1/stream/tok')
    for (const bad of [
      'https://192.168.1.100:18920/lan/v1/stream/tok',
      'http://192.168.1.100:80/lan/v1/stream/tok',
      'http://127.0.0.1:18920/lan/v1/stream/tok',
      'http://100.64.0.1:18920/lan/v1/stream/tok',
      'http://169.254.1.1:18920/lan/v1/stream/tok',
      'http://8.8.8.8:18920/lan/v1/stream/tok',
      'http://lan.local:18920/lan/v1/stream/tok',
      'http://user:pass@192.168.1.100:18920/lan/v1/stream/tok',
      'http://192.168.1.100:18920/lan/v1/stream/tok?a=1',
      'http://192.168.1.100:18920/lan/v1/stream/%2e%2e/secret',
      'http://192.168.1.100:18920/lan/v1/stream/tok/a%2fb.mp4',
      'http://192.168.1.100:18920/lan/v1/stream/tok/a/b.mp4',
      'http://192.168.1.100:18920/other/path',
    ]) {
      expect(validateLanStreamUrl(bad), bad).toBeNull()
    }
  })
})
