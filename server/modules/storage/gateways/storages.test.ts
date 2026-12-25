import { SHARE_DRIVE_KINDS, STORAGE_KINDS, type StorageKind } from '@shared/types/storage'
import { expect, it } from 'vitest'
import type { StorageConfig } from '../ports'
import { openRapidUploadChallenge } from '../usecases/rapid-upload'
import { storageGateways } from './storages'

const plans = {
  '115': { algorithms: ['sha1', 'prefixSha1'] },
  baidu: { algorithms: ['md5', 'prefixMd5', 'partMd5'], partSizeBytes: 4194304 },
  quark: { algorithms: ['md5', 'sha1'] },
  uc: { algorithms: ['md5', 'sha1'] },
  '123pan': { algorithms: ['md5'], listsContentDigests: true },
  tianyi: { algorithms: ['md5', 'partMd5'], partSizeBytes: 10485760 },
  mobile: { algorithms: ['md5', 'sha256'] },
  guangya: { algorithms: ['md5', 'gcid'] },
  pikpak: { algorithms: ['gcid'] },
}

it("[spec: requests/share-digest-trust] vouches only for share digests that are the content's own", async () => {
  const vouched = Object.fromEntries(
    SHARE_DRIVE_KINDS.flatMap((kind) => {
      const algorithms = storageGateways[kind].shareDigests
      return algorithms ? [[kind, [...algorithms]]] : []
    }),
  )
  expect(vouched).toEqual({
    '123pan': ['md5'],
    '115': ['sha1'],
    aliyundrive: ['sha1'],
    guangya: ['gcid'],
    mobile: ['md5'],
    pikpak: ['gcid'],
    tianyi: ['md5'],
    uc: ['md5'],
  })
  expect(storageGateways.quark.shareDigests).toBeUndefined()
  expect(storageGateways.uc.readShareDigests).toBeTypeOf('function')
  expect(SHARE_DRIVE_KINDS.filter((kind) => 'createShareDownloadRequest' in storageGateways[kind])).toEqual([])
})

it('[spec: cloud-drives/uploads] registers an upload, content check and share transfer on all registered cloud drives', async () => {
  expect([...SHARE_DRIVE_KINDS].sort()).toEqual([...Object.keys(plans), 'aliyundrive'].sort())
  for (const kind of SHARE_DRIVE_KINDS) {
    const gateway = storageGateways[kind]
    expect(gateway.createMultipartUpload).toBeTypeOf('function')
    expect(gateway.completeMultipartUpload).toBeTypeOf('function')
    expect(gateway.listShareFiles).toBeTypeOf('function')
    expect(gateway.transferShare).toBeTypeOf('function')
    if (kind === 'aliyundrive') {
      expect(gateway.createDownloadLink).toBeTypeOf('function')
      expect(gateway.createDownloadRequest).toBeUndefined()
    } else {
      expect(gateway.createDownloadRequest).toBeTypeOf('function')
    }
    expect(Boolean(gateway.rangeProof)).toBe(kind === '115' || kind === 'quark')
    expect(gateway.uploadMode).toBe(
      ['115', 'baidu', 'mobile', 'guangya', 'quark', 'aliyundrive'].includes(kind) ? 'sequential' : undefined,
    )
    expect(Boolean(gateway.relayPart)).toBe(kind === 'baidu')
    if (kind === 'aliyundrive') {
      expect(gateway.rapidUploadSeed).toBeTypeOf('function')
      continue
    }
    const config: StorageConfig = {
      kind,
      bucket: 'disk',
      endpoint: '',
      region: 'auto',
      prefix: '',
      options: { forcePathStyle: true },
      credentials: {},
    }
    expect(await openRapidUploadChallenge('key', 'drive', config, gateway)).toEqual(plans[kind])
  }
})

it('[spec: cloud-drives/parts-follow-hash] needs part hash states only from UC and Quark web sessions', () => {
  const config = (kind: StorageKind, credentials: StorageConfig['credentials']): StorageConfig => ({
    kind,
    endpoint: '',
    bucket: 'disk',
    region: 'auto',
    prefix: '',
    options: { forcePathStyle: true },
    credentials,
  })
  expect(storageGateways.uc.needsPartHashState?.(config('uc', {}))).toBe(true)
  expect(storageGateways.quark.needsPartHashState?.(config('quark', { authMode: 'web', driveSession: '{}' }))).toBe(
    true,
  )
  expect(storageGateways.quark.needsPartHashState?.(config('quark', { driveSession: '__pus=cookie' }))).toBe(true)
  expect(storageGateways.quark.needsPartHashState?.(config('quark', { driveSession: '{"clientId":"app"}' }))).toBe(
    false,
  )
  for (const kind of STORAGE_KINDS) {
    if (kind === 'uc' || kind === 'quark') continue
    expect(storageGateways[kind].needsPartHashState).toBeUndefined()
  }
})
