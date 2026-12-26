import { describe, expect, it } from 'vitest'
import { resolveLanPrefetchSecret, signLanPrefetchGrant, verifyLanPrefetchGrant } from './lan-prefetch-grant'

describe('lan-prefetch-grant', () => {
  const secret = '0123456789abcdef0123456789abcdef'

  it('signs and verifies grants scoped to downloaderId, fileId, and expiry', async () => {
    const now = 1_798_200_000
    const token = await signLanPrefetchGrant(secret, {
      downloaderId: 'dl-1',
      fileId: 'file-1',
      exp: now + 3600,
    })

    await expect(verifyLanPrefetchGrant(secret, token, { downloaderId: 'dl-1', fileId: 'file-1', nowSec: now })).resolves.toBe(
      true,
    )
    await expect(verifyLanPrefetchGrant(secret, token, { downloaderId: 'dl-2', fileId: 'file-1', nowSec: now })).resolves.toBe(
      false,
    )
    await expect(verifyLanPrefetchGrant(secret, token, { downloaderId: 'dl-1', fileId: 'file-2', nowSec: now })).resolves.toBe(
      false,
    )
    await expect(
      verifyLanPrefetchGrant(secret, token, { downloaderId: 'dl-1', fileId: 'file-1', nowSec: now + 3601 }),
    ).resolves.toBe(false)
    await expect(verifyLanPrefetchGrant(secret, `${token}x`, { downloaderId: 'dl-1', fileId: 'file-1', nowSec: now })).resolves.toBe(
      false,
    )
  })

  it('derives fallback secret when lanPrefetchGrantSecret is absent', async () => {
    const derived = await resolveLanPrefetchSecret({ downloadResourceRefSecret: 'ref-secret' })
    expect(derived.length).toBeGreaterThan(20)
    expect(derived).not.toBe('ref-secret')
    const direct = await resolveLanPrefetchSecret({
      lanPrefetchGrantSecret: 'direct-secret',
      downloadResourceRefSecret: 'ref-secret',
    })
    expect(direct).toBe('direct-secret')
  })
})
