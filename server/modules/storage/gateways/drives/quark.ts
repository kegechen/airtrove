import { Buffer } from 'node:buffer'
import { createHash, createHmac } from 'node:crypto'
import { z } from 'zod'
import { type DigestRequest, DriveProofRequired, type StorageGateway } from '../../ports'
import { type DriveContext, DriveError } from './client'
import { checked, downloadUrl, md5, nonempty, parseJson, sha1, sizeBytes } from './drive-request'
import { abortUpload, beginUpload, finishUpload, signPart, signParts } from './multipart'
import { quarkAgentId, quarkAuth, quarkRequest, quarkSession, signature } from './quark-auth'
import { quarkWebDrive, quarkWebUpload } from './quark-uc-web'
import { listShareFiles, transferShare } from './share'
import {
  download,
  downloadRaw,
  driveContext,
  type Files,
  listFiles,
  listFolders,
  locateUpload,
  probe,
  readQuota,
} from './tree'
import type { UploadFactory } from './upload'

const session = (context: DriveContext) =>
  checked(quarkSession, parseJson(context.credential, 'authorization'), 'authorization')
const fid = z.string().regex(/^[\w-]+$/)
const cursorSchema = z.looseObject({ token: nonempty })
const page = z.object({
  last_page: z.boolean(),
  next_query_cursor: z.unknown().optional(),
  file_list: z.array(
    z.object({
      fid,
      filename: nonempty,
      file_type: z.coerce.string().regex(/^\d+$/),
      size: sizeBytes.optional(),
      md5: md5.nullish(),
    }),
  ),
})
export const quarkFiles: Files = (context) => {
  const client = session(context)
  const post = (path: string, body: Record<string, unknown>) =>
    quarkRequest(context.fetch, client, `/open/v1/${path}`, body)
  return {
    rootId: '0',
    async list(parentId, cursor) {
      const data = checked(
        page,
        await post('file/list', {
          parent_fid: parentId,
          size: 100,
          sort: 'updated_at:desc',
          query_cursor: cursor ? parseJson(cursor, 'invalid') : undefined,
        }),
      )
      return {
        items: data.file_list.map((f) => ({
          id: f.fid,
          name: f.filename,
          folder: f.file_type === '0',
          sizeBytes: f.file_type === '0' ? 0 : checked(sizeBytes, f.size),
          digest: f.md5 ? { algorithm: 'md5' as const, value: f.md5 } : undefined,
        })),
        next: data.last_page ? null : JSON.stringify(checked(cursorSchema, data.next_query_cursor)),
      }
    },
    async createFolder(parentId, name) {
      return checked(z.object({ fid }), await post('dir', { dir_path: name, pdir_fid: parentId })).fid
    },
    async download(file) {
      const { download_url } = checked(
        z.object({ download_url: nonempty }),
        await post('file/get_download_url', { fid: file.id }),
      )
      return {
        url: downloadUrl(download_url, ['quark.cn']).href,
        headers: { Cookie: `x_pan_client_id=${client.clientId}; x_pan_access_token=${client.accessToken}` },
        getOnly: true,
      }
    },
  }
}
const pending = z.object({ task_id: nonempty, part_size: z.int().positive(), total: z.int().positive(), md5 })
const signed = z.object({
  common_headers: z.object({ 'X-Oss-Date': nonempty, 'X-Oss-Content-Sha256': nonempty }),
  upload_urls: z.array(
    z.object({
      part_number: z.int().positive(),
      upload_url: nonempty,
      signature_info: z.object({ signature: z.string().regex(/^OSS(?:4-HMAC-SHA256)? [ -~]+$/) }),
    }),
  ),
})
const pre = '/open/v1/file/upload_pre'
const digest = (text: string) => createHash('md5').update(text).digest('hex')
function sample(text: string, size: number, relay: boolean) {
  const first = digest(text)
  const seed = digest(first)
  const start = Number(BigInt(`0x${seed.slice(0, 16)}`) % BigInt(size))
  return { seed: relay ? first : seed, start, length: Math.min(8, size - start) }
}
function part(state: z.infer<typeof pending>, n: number) {
  const part_number = checked(
    z
      .int()
      .min(1)
      .max(Math.ceil(state.total / state.part_size)),
    n,
  )
  return { part_number, part_size: Math.min(state.part_size, state.total - (n - 1) * state.part_size) }
}
export const quarkUpload: UploadFactory = (context) => {
  const client = session(context)
  const post = (path: string, body: Record<string, unknown>) =>
    quarkRequest(context.fetch, client, `/open/v1/file/${path}`, body)
  return {
    async start({ name, parentId, totalBytes, hashes }) {
      const size = checked(z.int().positive(), totalBytes)
      const hash = checked(z.object({ md5, sha1 }), hashes)
      const proof = hashes.proof
      const now = Date.now()
      const time = proof ? Number(proof.key.split('.')[0]) : now
      if (!Number.isSafeInteger(time) || time > now || now - time > 120000) throw new DriveError('invalid')
      const relay = 'source' in client
      const tag = createHmac('sha256', client.clientSecret)
        .update(
          JSON.stringify([
            client.clientId,
            client.userId,
            relay ? client.source : client.deviceId,
            time,
            parentId,
            name,
            size,
            hash,
          ]),
        )
        .digest('hex')
      const key = `${time}.${tag}`
      const a = sample(client.userId + signature(client, 'POST', pre, time), size, relay)
      const b = sample(String(size), size, relay)
      if (!proof) throw new DriveProofRequired(key, a.start, a.start + a.length - 1, b.start)
      if (
        key !== proof.key ||
        !('codes' in proof) ||
        [a, b].some((s, i) => Buffer.from(proof.codes[i], 'base64').length !== s.length)
      )
        throw new DriveError('invalid')
      const raw = await quarkRequest(
        context.fetch,
        client,
        pre,
        {
          file_name: name,
          pdir_fid: parentId,
          size,
          ...hash,
          format_type: 'application/octet-stream',
          ...(relay
            ? { same_path_reuse: true }
            : {
                agent_id: quarkAgentId,
                device_id: client.deviceId,
                device_name: 'Airtrove',
                same_path_file_reuse: true,
              }),
          l_created_at: time,
          l_updated_at: time,
          proof_version: 'v1',
          proof_seed1: a.seed,
          proof_seed2: b.seed,
          proof_code1: proof.codes[0],
          proof_code2: proof.codes[1],
        },
        {},
        time,
      )
      const result = checked(z.object({ finish: z.boolean(), fid: fid.optional() }), raw)
      if (result.finish) return { instant: true, state: null, fileId: result.fid, resultEtag: hash.md5 }
      const { task_id, part_size } = checked(pending.pick({ task_id: true, part_size: true }), raw)
      return { partSizeBytes: part_size, state: { task_id, part_size, total: size, md5: hash.md5 } }
    },
    async grants(raw, numbers) {
      const state = checked(pending, raw)
      const { common_headers, upload_urls } = checked(
        signed,
        await post('get_upload_urls', { task_id: state.task_id, part_info_list: numbers.map((n) => part(state, n)) }),
      )
      return upload_urls.map((u) => {
        const url = downloadUrl(u.upload_url, ['pds.quark.cn', 'aliyuncs.com'])
        const headers = { ...common_headers, Authorization: u.signature_info.signature }
        const outbound = JSON.stringify([url.href, headers])
        if (
          [client.clientSecret, client.accessToken].some(
            (value) => outbound.includes(value) || outbound.includes(encodeURIComponent(value)),
          )
        )
          throw new DriveError('invalid')
        return {
          url: url.href,
          partNumber: u.part_number,
          headers,
          method: 'PUT' as const,
          expiresAt: Date.now() + 600000,
        }
      })
    },
    async complete(raw, parts) {
      const state = checked(pending, raw)
      const list = parts.slice().sort((a, b) => a.partNumber - b.partNumber)
      if (
        list.length !== Math.ceil(state.total / state.part_size) ||
        list.some((p, i) => p.partNumber !== i + 1 || !p.etag)
      )
        throw new DriveError('invalid')
      const result = checked(
        z.object({ finish: z.boolean(), fid: fid.optional() }),
        await post('upload_finish', {
          task_id: state.task_id,
          part_info_list: list.map((p) => ({ ...part(state, p.partNumber), etag: p.etag })),
        }),
      )
      if (!result.finish) throw new DriveError('pending')
      return { fileId: result.fid, resultEtag: state.md5 }
    },
  }
}
const isWebQuark = (context: DriveContext) => context.authMode === 'web' || !context.credential.trim().startsWith('{')
const quarkUnifiedFiles: Files = (context) => (isWebQuark(context) ? quarkWebDrive(context) : quarkFiles(context))
const quarkUnifiedUpload: UploadFactory = (context) =>
  isWebQuark(context) ? quarkWebUpload(context) : quarkUpload(context)
const quarkShareClient = (context: DriveContext) =>
  quarkWebDrive({ ...context, credential: context.shareCredential ?? context.credential })

const digests: DigestRequest = { algorithms: ['md5', 'sha1'] }
const grants = signParts(quarkUnifiedUpload)
export const quarkStorageGateway: StorageGateway = {
  deviceAuth: quarkAuth,
  needsPartHashState: (config) => isWebQuark(driveContext(config, fetch)),
  digests,
  rangeProof: true,
  uploadMode: 'sequential',
  listShareFiles: listShareFiles(quarkShareClient),
  transferShare: transferShare(quarkShareClient),
  probe: probe(quarkUnifiedFiles),
  readQuota: readQuota(quarkUnifiedFiles),
  listFolders: listFolders(quarkUnifiedFiles),
  listFiles: listFiles(quarkUnifiedFiles),
  locateUpload: locateUpload(quarkUnifiedFiles),
  createDownloadRequest: download(quarkUnifiedFiles),
  createRawDownloadRequest: downloadRaw(quarkUnifiedFiles),
  createMultipartUpload: beginUpload(quarkUnifiedFiles, quarkUnifiedUpload, digests),
  presignUploadPart: signPart(grants),
  presignUploadParts: grants,
  completeMultipartUpload: finishUpload(quarkUnifiedFiles, quarkUnifiedUpload),
  abortMultipartUpload: abortUpload(quarkUnifiedUpload),
}
