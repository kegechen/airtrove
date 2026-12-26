import { type AppDeps, createDeps, resolveRuntimeEnv, storageCredentialsSecret } from '@server/composition'
import type { Env, RawEnv } from '@server/env'
import {
  type ClientNetwork,
  extractClientNetwork,
  isSameHomeNetwork,
  type NodeNetworkSnapshot,
  normalizePublicIp,
  validateLanStreamUrl,
  verifyIpAttestation,
} from '@server/kernel/client-network'
import type {
  AgentTaskAssignment,
  DownloaderHubStatus,
  DownloaderNodePresence,
  DownloadRecord,
  NodeRpcAnswer,
  NodeRpcCall,
  StreamFile,
  StreamLayout,
  StreamPieceWait,
  StreamPieceWaitResult,
  TorrentLookUp,
} from '@server/modules/acquisition'
import {
  claimHostedTask,
  downloadFailedOf,
  lookUpTorrentFile,
  meterHostedTraffic,
  type NodeProgress,
  nodeFailureOutcome,
  ON_NODE_STATUSES,
  PendingNodeCalls,
  planTorrentLookUps,
  progressOfNotification,
  progressOfTaskProgress,
  progressPatch,
  recordNodePresence,
  requeueNodeDownloads,
  rerouteQueuedDownloads,
  STREAM_READAHEAD_BYTES,
  taskAssignment,
  withdrawHostedDownload,
} from '@server/modules/acquisition'
import { permitHashReports } from '@server/modules/platform'
import { isDownloadFinished } from '@shared/downloads'
import {
  isDownloadProgress,
  NODE_PROTOCOL_VERSION,
  type NodeToInstanceFrame,
  parseNodeToInstance,
  RPC_PROTOCOL_VERSION,
  type RpcRequest,
  type TaskMetadata,
} from '@shared/node-channel'
import { closeUnlessClosed } from './sockets'

function changesNothing(record: DownloadRecord, patch: Partial<DownloadRecord>): boolean {
  return (Object.keys(patch) as Array<keyof DownloadRecord>).every((key) => patch[key] === record[key])
}

interface AgentSocketAttachment {
  downloaderId: string
  nodeId: string | null
  nodeKey?: string | null
  connectedAt: string
  lastSeenAt: string
  agentVersion: string | null
  agentCommit: string | null
  protocolVersion?: number | null
  capabilities?: string[] | null
  connectedNet?: ClientNetwork | null
}

interface CachedLanNetwork extends NodeNetworkSnapshot {
  expiresAt: number
}

const LAN_CAPABILITY = 'lan_serve'
const LAN_RPC_TIMEOUT_MS = 2_500
const LAN_NETWORK_CACHE_TTL_MS = 5 * 60_000

type AgentInboundMessage = Extract<NodeToInstanceFrame, { type: string }>
type TaskEvent =
  | Exclude<AgentInboundMessage, { type: 'task.progress' | 'worker.hello' | 'permit.request' }>
  | { type: 'progress'; downloadId: string; progress: NodeProgress }

const NODE_RPC_TIMEOUT_MS = 5_000

const AGENT_TAG = 'agent'

const NODE_KEY_PREFIX = 'node-key:'

function nodeKeyTag(keyThumbprint: string) {
  return `${NODE_KEY_PREFIX}${keyThumbprint}`
}

function nodeTag(nodeId: string) {
  return `node:${nodeId}`
}

type PieceWaiter = (result: StreamPieceWaitResult) => void

export class DownloaderHub {
  private readonly waiters = new Map<string, Set<PieceWaiter>>()
  private readonly nodes = new Map<string, string | null>()
  private readonly taskEvents = new Map<string, Promise<void>>()
  private readonly lanNetworks = new Map<string, CachedLanNetwork>()
  private readonly calls = new PendingNodeCalls<WebSocket>({
    set: (run, ms) => setTimeout(run, ms),
    clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  })

  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: RawEnv,
  ) {
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'))
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS pending_assignments (
        download_id TEXT PRIMARY KEY NOT NULL,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )
    `)
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS stream_layouts (
        download_id TEXT PRIMARY KEY NOT NULL,
        layout_json TEXT NOT NULL
      )
    `)
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS stream_pieces (
        download_id TEXT NOT NULL,
        piece INTEGER NOT NULL,
        PRIMARY KEY (download_id, piece)
      )
    `)
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)

    if (request.method === 'GET' && url.pathname === '/session') {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket upgrade', { status: 426 })
      }
      const downloaderId = request.headers.get('X-Downloader-Id')?.trim()
      if (!downloaderId) {
        return new Response('Missing downloader session identity', { status: 400 })
      }

      const pair = new WebSocketPair()
      const [client, server] = Object.values(pair)
      const now = new Date().toISOString()
      const nodeId = request.headers.get('X-Node-Id')?.trim() || null
      const nodeKey = request.headers.get('X-Node-Key')?.trim() || null
      const connectedNet = await extractClientNetwork(request, this.env.LAN_IP_SECRET)
      const attachment: AgentSocketAttachment = {
        downloaderId,
        nodeId,
        nodeKey,
        connectedAt: now,
        lastSeenAt: now,
        agentVersion: null,
        agentCommit: null,
        protocolVersion: null,
        capabilities: null,
        connectedNet,
      }
      this.lanNetworks.delete(nodeId ?? downloaderId)
      this.ctx.acceptWebSocket(server, [
        AGENT_TAG,
        ...(nodeKey ? [nodeKeyTag(nodeKey)] : []),
        ...(nodeId ? [nodeTag(nodeId)] : []),
      ])
      server.serializeAttachment(attachment)
      return new Response(null, { status: 101, webSocket: client })
    }

    if (request.method === 'POST' && url.pathname === '/close') {
      const { keyThumbprint } = (await request.json()) as { keyThumbprint?: string }
      const sockets = this.ctx.getWebSockets(keyThumbprint ? nodeKeyTag(keyThumbprint) : AGENT_TAG)
      for (const ws of sockets) ws.close(4401, 'Session revoked')
      return Response.json({ closed: sockets.length })
    }

    if (request.method === 'GET' && url.pathname === '/status') {
      return Response.json(this.readStatus())
    }

    if (request.method === 'POST' && url.pathname === '/dispatch') {
      const assignment = (await request.json()) as AgentTaskAssignment
      const sockets = this.openAgentSockets()
      if (sockets.length > 0) {
        const serialized = JSON.stringify(assignment)
        for (const ws of sockets) {
          ws.send(serialized)
        }
        return Response.json({ delivered: true, queued: false })
      }
      this.ctx.storage.sql.exec(
        'INSERT OR REPLACE INTO pending_assignments (download_id, payload_json, created_at) VALUES (?, ?, ?)',
        assignment.downloadId,
        JSON.stringify(assignment),
        Date.now(),
      )
      return Response.json({ delivered: false, queued: true })
    }

    if (request.method === 'POST' && (url.pathname === '/cancel' || url.pathname === '/abort')) {
      const payload = (await request.json()) as { downloadId: string; reason?: string }
      this.ctx.storage.sql.exec('DELETE FROM pending_assignments WHERE download_id = ?', payload.downloadId)
      const messageType = url.pathname === '/cancel' ? 'task.cancel' : 'task.abort'
      const sockets = await this.socketsFor(payload.downloadId)
      const serialized = JSON.stringify({ type: messageType, downloadId: payload.downloadId, reason: payload.reason })
      for (const ws of sockets) {
        ws.send(serialized)
      }
      return Response.json({ delivered: sockets.length > 0 })
    }

    if (request.method === 'POST' && url.pathname === '/pause') {
      const { downloadId } = (await request.json()) as { downloadId: string }
      this.ctx.storage.sql.exec('DELETE FROM pending_assignments WHERE download_id = ?', downloadId)
      const sockets = await this.socketsFor(downloadId)
      const serialized = JSON.stringify({ type: 'task.pause', downloadId })
      for (const ws of sockets) ws.send(serialized)
      return Response.json({ delivered: sockets.length > 0 })
    }

    if (request.method === 'POST' && url.pathname === '/rpc') {
      const { downloadId, calls, timeoutMs } = (await request.json()) as {
        downloadId: string | null
        calls: NodeRpcCall[]
        timeoutMs?: number
      }
      return Response.json(await this.callNode(downloadId, calls, timeoutMs ?? NODE_RPC_TIMEOUT_MS))
    }

    if (request.method === 'POST' && url.pathname === '/lan/resolve') {
      const input = (await request.json()) as {
        clientNet: ClientNetwork
        allowIpv4: boolean
        storageId: string
        remoteId: string
        remotePath: string
        fileName: string
        sizeBytes: number
      }
      return Response.json({ url: await this.resolveLanPlayback(input) })
    }

    if (request.method === 'POST' && url.pathname === '/lan/rpc') {
      const { method, params, timeoutMs } = (await request.json()) as {
        method?: unknown
        params?: unknown[]
        timeoutMs?: number
      }
      if (
        method !== 'airtrove.lanPrefetch' &&
        method !== 'airtrove.lanCacheStatus' &&
        method !== 'airtrove.lanPrefetchCancel'
      ) {
        return new Response('Unsupported LAN RPC method', { status: 400 })
      }
      return Response.json(await this.callLanNode(method, Array.isArray(params) ? params : [], timeoutMs ?? 5_000))
    }

    if (request.method === 'POST' && url.pathname === '/torrent/look-up') {
      const { downloadId, file } = (await request.json()) as { downloadId: string; file: TorrentLookUp }
      const { deps, env } = await this.runtime()
      return Response.json({ goesOn: await lookUpTorrentFile(deps, storageCredentialsSecret(env), downloadId, file) })
    }

    if (request.method === 'GET' && url.pathname === '/stream/layout') {
      const layout = this.readLayout(url.searchParams.get('downloadId') ?? '')
      return layout ? Response.json(layout) : new Response('Not found', { status: 404 })
    }

    if (request.method === 'POST' && url.pathname === '/stream/wait') {
      const wait = (await request.json()) as StreamPieceWait
      return Response.json({ result: await this.waitForPiece(wait) })
    }

    if (request.method === 'POST' && url.pathname === '/stream/piece') {
      const { downloadId, piece } = (await request.json()) as { downloadId: string; piece: number }
      this.ctx.storage.sql.exec(
        'INSERT OR IGNORE INTO stream_pieces (download_id, piece) VALUES (?, ?)',
        downloadId,
        piece,
      )
      this.wake(`${downloadId}:${piece}`, 'stored')
      return Response.json({ ok: true })
    }

    if (request.method === 'POST' && url.pathname === '/stream/release') {
      const { downloadId } = (await request.json()) as { downloadId: string }
      this.releaseStream(downloadId)
      return Response.json({ ok: true })
    }

    return new Response('Not found', { status: 404 })
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string') return
    const decoded = parseNodeToInstance(message)
    if (!decoded.ok) {
      // [spec: downloads/nodes/broken-frame-ignored]
      console.warn('Dropped a node frame', decoded.error)
      if (decoded.error === 'the frame is not JSON') {
        ws.send(JSON.stringify({ type: 'hub.error', detail: 'Invalid JSON frame.' }))
      }
      return
    }
    const frame = decoded.frame

    const attachment = (ws.deserializeAttachment() as AgentSocketAttachment | null) ?? null
    if (!attachment) return

    const nowIso = new Date().toISOString()
    attachment.lastSeenAt = nowIso

    if (!('type' in frame)) {
      ws.serializeAttachment(attachment)
      if ('result' in frame || 'error' in frame) this.calls.answer(ws, frame)
      if (isDownloadProgress(frame)) {
        // [spec: downloads/tasks/progress/progress-stored]
        const progress = progressOfNotification(frame.params[0])
        await this.queueTaskEvent(ws, attachment, { type: 'progress', downloadId: progress.downloadId, progress })
      }
      return
    }
    const parsed: AgentInboundMessage = frame

    if (parsed.type === 'worker.hello') {
      attachment.agentVersion = parsed.agentVersion ?? attachment.agentVersion
      attachment.agentCommit = parsed.agentCommit ?? attachment.agentCommit
      attachment.protocolVersion = parsed.protocolVersion ?? null
      attachment.capabilities = parsed.capabilities ?? null
      ws.serializeAttachment(attachment)
      await this.recordPresence(attachment.downloaderId, {
        nodeId: attachment.nodeId,
        online: true,
        at: nowIso,
        agentVersion: attachment.agentVersion,
        agentCommit: attachment.agentCommit,
        platform: parsed.platform ?? null,
        capabilities: parsed.capabilities ?? null,
      })
      if (ws.readyState !== WebSocket.OPEN) return
      ws.send(
        JSON.stringify({
          type: 'hub.welcome',
          protocolVersion: NODE_PROTOCOL_VERSION,
          downloaderId: attachment.downloaderId,
          serverTime: Date.now(),
        }),
      )
      await this.restoreAssignments(ws, attachment.downloaderId)
      await this.rerouteWaiting()
      return
    }

    ws.serializeAttachment(attachment)

    if (parsed.type === 'task.claim') {
      const { deps, env } = await this.runtime()
      const answer = await claimHostedTask(deps, env, {
        downloaderId: attachment.downloaderId,
        nodeId: attachment.nodeId,
        downloadId: parsed.downloadId,
      })
      if (answer.type !== 'task.refused' && attachment.nodeId) this.nodes.set(parsed.downloadId, attachment.nodeId)
      ws.send(JSON.stringify(answer))
      return
    }

    if (parsed.type === 'permit.request') {
      const tag = this.ctx.getTags(ws).find((item) => item.startsWith(NODE_KEY_PREFIX))
      if (!tag) return
      const { deps } = await this.runtime()
      ws.send(
        JSON.stringify({
          type: 'permit.result',
          ...(await permitHashReports(deps, tag.slice(NODE_KEY_PREFIX.length))),
        }),
      )
      return
    }

    await this.queueTaskEvent(
      ws,
      attachment,
      // [spec: downloads/tasks/progress/previous-node-accepted]
      parsed.type === 'task.progress'
        ? { type: 'progress', downloadId: parsed.downloadId, progress: progressOfTaskProgress(parsed) }
        : parsed,
    )
  }

  private async queueTaskEvent(ws: WebSocket, attachment: AgentSocketAttachment, event: TaskEvent): Promise<void> {
    const { downloadId } = event
    const previous = this.taskEvents.get(downloadId)
    const apply = () => this.applyTaskEvent(ws, attachment, event)
    const pending = previous ? previous.then(apply, apply) : apply()
    this.taskEvents.set(downloadId, pending)
    try {
      await pending
    } finally {
      if (this.taskEvents.get(downloadId) === pending) this.taskEvents.delete(downloadId)
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    this.calls.closed(ws)
    closeUnlessClosed(ws, code, reason)
    await this.recordClosed(ws)
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    this.calls.closed(ws)
    closeUnlessClosed(ws, 1011, 'WebSocket error')
    await this.recordClosed(ws)
  }

  private async recordClosed(ws: WebSocket): Promise<void> {
    const attachment = ws.deserializeAttachment() as AgentSocketAttachment | null
    if (!attachment) return
    const open = (tag: string) =>
      this.ctx.getWebSockets(tag).filter((socket) => socket !== ws && socket.readyState === WebSocket.OPEN)
    const cacheKey = attachment.nodeId ?? attachment.downloaderId
    const hasSameKeyOpen = open(AGENT_TAG).some((socket) => {
      const other = socket.deserializeAttachment() as AgentSocketAttachment | null
      return other !== null && (other.nodeId ?? other.downloaderId) === cacheKey
    })
    if (!hasSameKeyOpen) this.lanNetworks.delete(cacheKey)
    if (attachment.nodeId && open(nodeTag(attachment.nodeId)).length > 0) return
    await this.recordPresence(attachment.downloaderId, {
      nodeId: attachment.nodeId,
      online: open(AGENT_TAG).length > 0,
      at: attachment.lastSeenAt,
    })
    if (!attachment.nodeId) return
    const nodeId = attachment.nodeId
    for (const [downloadId, owner] of this.nodes) if (owner === nodeId) this.nodes.set(downloadId, null)
    try {
      const { deps, env } = await this.runtime()
      await requeueNodeDownloads(deps, env, { downloaderId: attachment.downloaderId, nodeId })
    } catch (error) {
      console.warn('Could not submit the lost node’s downloads again', error)
    }
  }

  private async rerouteWaiting(): Promise<void> {
    try {
      const { deps, env } = await this.runtime()
      await rerouteQueuedDownloads(deps, env)
    } catch (error) {
      console.warn('Could not move the downloads waiting in the cloud’s queue', error)
    }
  }

  private async recordPresence(downloaderId: string, presence: DownloaderNodePresence): Promise<void> {
    try {
      await recordNodePresence((await this.runtime()).deps, downloaderId, presence)
    } catch (error) {
      console.warn('Could not record node presence', error)
    }
  }

  private async runtime() {
    const env = await resolveRuntimeEnv(this.env)
    return { env, deps: createDeps(env, undefined, (work) => this.ctx.waitUntil(work())) }
  }

  private async socketsFor(downloadId: string): Promise<WebSocket[]> {
    let nodeId = this.nodes.get(downloadId)
    if (nodeId === undefined) {
      const { deps } = await this.runtime()
      nodeId = (await deps.downloadsRepo.findById(downloadId))?.downloaderNodeId ?? null
      this.nodes.set(downloadId, nodeId)
    }
    return this.ctx.getWebSockets(nodeId ? nodeTag(nodeId) : AGENT_TAG).filter((ws) => ws.readyState === WebSocket.OPEN)
  }

  private openAgentSockets(): WebSocket[] {
    return this.ctx.getWebSockets(AGENT_TAG).filter((ws) => ws.readyState === WebSocket.OPEN)
  }

  private async callNode(downloadId: string | null, calls: NodeRpcCall[], timeoutMs: number): Promise<NodeRpcAnswer> {
    const sockets = downloadId === null ? this.openAgentSockets() : await this.socketsFor(downloadId)
    if (sockets.length === 0) return { answered: false, reason: 'offline' }
    // [spec: downloads/tasks/showing/stored-details-when-node-unreachable]
    const ws = sockets.find((socket) => {
      const version = (socket.deserializeAttachment() as AgentSocketAttachment | null)?.protocolVersion
      return typeof version === 'number' && version >= RPC_PROTOCOL_VERSION
    })
    if (!ws) return { answered: false, reason: 'unsupported' }
    return this.callSocket(ws, calls, timeoutMs)
  }

  private async callSocket(ws: WebSocket, calls: NodeRpcCall[], timeoutMs: number): Promise<NodeRpcAnswer> {
    const id = crypto.randomUUID()
    const answer = this.calls.open(id, ws, timeoutMs)
    const request: RpcRequest = {
      jsonrpc: '2.0',
      id,
      method: 'system.multicall',
      params: [calls.map(({ method, params }) => ({ methodName: method, params: params ?? [] }))],
    }
    try {
      ws.send(JSON.stringify(request))
    } catch {
      this.calls.closed(ws)
    }
    const outcome = await answer
    if (typeof outcome === 'string') return { answered: false, reason: outcome }
    if ('error' in outcome || !Array.isArray(outcome.result)) return { answered: false, reason: 'unsupported' }
    return { answered: true, results: outcome.result }
  }

  private async resolveLanPlayback(input: {
    clientNet: ClientNetwork
    allowIpv4: boolean
    storageId: string
    remoteId: string
    remotePath: string
    fileName: string
    sizeBytes: number
  }): Promise<string | null> {
    if (input.clientNet?.country !== 'CN') return null
    const now = Date.now()
    const nowSec = Math.floor(now / 1000)
    const candidates = this.openAgentSockets().filter((ws) => {
      const att = ws.deserializeAttachment() as AgentSocketAttachment | null
      return (
        att !== null &&
        typeof att.protocolVersion === 'number' &&
        att.protocolVersion >= RPC_PROTOCOL_VERSION &&
        Array.isArray(att.capabilities) &&
        att.capabilities.includes(LAN_CAPABILITY)
      )
    })
    for (const ws of candidates) {
      const att = ws.deserializeAttachment() as AgentSocketAttachment | null
      if (!att) continue
      const cacheKey = att.nodeId ?? att.downloaderId
      const cached = this.lanNetworks.get(cacheKey)
      if (cached && cached.expiresAt > now && !isSameHomeNetwork(input.clientNet, cached, { allowIpv4: input.allowIpv4 })) {
        continue
      }
      const answer = await this.callSocket(
        ws,
        [
          {
            method: 'airtrove.lanResolve',
            params: [
              {
                storageId: input.storageId,
                remoteId: input.remoteId,
                remotePath: input.remotePath,
                fileName: input.fileName,
                sizeBytes: input.sizeBytes,
              },
            ],
          },
        ],
        LAN_RPC_TIMEOUT_MS,
      )
      if (!answer.answered) continue
      const raw = answer.results[0]
      if (!Array.isArray(raw)) continue
      const entry = raw[0]
      if (!entry || typeof entry !== 'object') continue
      const record = entry as { url?: unknown; ipv4Attest?: unknown; ipv6Attest?: unknown }
      const expectedSub = att.nodeKey ? `${att.downloaderId}:${att.nodeKey}` : ''
      let ipv4: ClientNetwork | null = null
      let ipv6: ClientNetwork | null = null
      if (expectedSub && this.env.LAN_IP_SECRET) {
        ;[ipv4, ipv6] = await Promise.all([
          verifyIpAttestation(record.ipv4Attest, expectedSub, this.env.LAN_IP_SECRET, nowSec),
          verifyIpAttestation(record.ipv6Attest, expectedSub, this.env.LAN_IP_SECRET, nowSec),
        ])
      }
      const hasAttested = Boolean(ipv4 || ipv6)
      if (!hasAttested && att.connectedNet) {
        const parsed = normalizePublicIp(att.connectedNet.ip)
        if (parsed?.family === 'ipv4') ipv4 = att.connectedNet
        else if (parsed?.family === 'ipv6') ipv6 = att.connectedNet
      }
      const snapshot: CachedLanNetwork = {
        ipv4,
        ipv6,
        expiresAt: Math.min(
          now + LAN_NETWORK_CACHE_TTL_MS,
          attestExpiryMs(ipv4 ? record.ipv4Attest : null, ipv6 ? record.ipv6Attest : null, now + LAN_NETWORK_CACHE_TTL_MS),
        ),
      }
      if (hasAttested && snapshot.expiresAt > now) this.lanNetworks.set(cacheKey, snapshot)
      if (!isSameHomeNetwork(input.clientNet, snapshot, { allowIpv4: input.allowIpv4 })) continue
      const validUrl = validateLanStreamUrl(record.url)
      if (validUrl) return validUrl
    }
    return null
  }

  private lanCandidateSockets(): WebSocket[] {
    const scored: Array<{ ws: WebSocket; lastSeenAt: string; connectedAt: string }> = []
    for (const ws of this.openAgentSockets()) {
      const att = ws.deserializeAttachment() as AgentSocketAttachment | null
      if (
        att !== null &&
        typeof att.protocolVersion === 'number' &&
        att.protocolVersion >= RPC_PROTOCOL_VERSION &&
        Array.isArray(att.capabilities) &&
        att.capabilities.includes(LAN_CAPABILITY)
      ) {
        scored.push({ ws, lastSeenAt: att.lastSeenAt, connectedAt: att.connectedAt })
      }
    }
    scored.sort((a, b) => {
      if (a.lastSeenAt !== b.lastSeenAt) return a.lastSeenAt > b.lastSeenAt ? -1 : 1
      if (a.connectedAt !== b.connectedAt) return a.connectedAt > b.connectedAt ? -1 : 1
      return 0
    })
    return scored.map((item) => item.ws)
  }

  private async callLanNode(
    method: 'airtrove.lanPrefetch' | 'airtrove.lanCacheStatus' | 'airtrove.lanPrefetchCancel',
    params: unknown[],
    timeoutMs: number,
  ): Promise<{ ok: true; result: unknown } | { ok: false; reason: 'offline' | 'timeout' | 'rpc-error'; message?: string }> {
    const candidates = this.lanCandidateSockets()
    if (candidates.length === 0) return { ok: false, reason: 'offline' }
    const deadline = Date.now() + Math.max(500, timeoutMs)
    let lastReason: 'offline' | 'timeout' | 'rpc-error' = 'offline'
    for (const ws of candidates) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        lastReason = 'timeout'
        break
      }
      const answer = await this.callSocket(ws, [{ method, params }], remaining)
      if (!answer.answered) {
        lastReason = answer.reason === 'timeout' ? 'timeout' : 'offline'
        continue
      }
      const raw = answer.results[0]
      if (Array.isArray(raw)) {
        return { ok: true, result: raw[0] }
      }
      const errMsg =
        raw && typeof raw === 'object' && typeof (raw as { message?: unknown }).message === 'string'
          ? (raw as { message: string }).message
          : 'Node returned an RPC error'
      return { ok: false, reason: 'rpc-error', message: errMsg }
    }
    return { ok: false, reason: lastReason }
  }

  private readStatus(): DownloaderHubStatus {
    const sockets = this.ctx.getWebSockets(AGENT_TAG)
    let connectedAt: string | null = null
    let lastSeenAt: string | null = null
    let agentVersion: string | null = null

    for (const ws of sockets) {
      const attachment = ws.deserializeAttachment() as AgentSocketAttachment | null
      if (!attachment) continue
      if (!connectedAt || attachment.connectedAt > connectedAt) connectedAt = attachment.connectedAt
      if (!lastSeenAt || attachment.lastSeenAt > lastSeenAt) lastSeenAt = attachment.lastSeenAt
      if (attachment.agentVersion) agentVersion = attachment.agentVersion
    }

    return {
      online: sockets.length > 0,
      connectionCount: sockets.length,
      connectedAt,
      lastSeenAt,
      agentVersion,
    }
  }

  private async restoreAssignments(ws: WebSocket, downloaderId: string): Promise<void> {
    const { deps, env } = await this.runtime()
    const pending = this.ctx.storage.sql
      .exec<{ download_id: string; payload_json: string }>(
        'SELECT download_id, payload_json FROM pending_assignments ORDER BY created_at ASC',
      )
      .toArray()
    for (const row of pending) {
      const download = await deps.downloadsRepo.getAssigned(downloaderId, row.download_id)
      if (download && (ON_NODE_STATUSES.includes(download.status) || download.status === 'submitting')) {
        if (ws.readyState !== WebSocket.OPEN) return
        ws.send(row.payload_json)
      }
      this.ctx.storage.sql.exec('DELETE FROM pending_assignments WHERE download_id = ?', row.download_id)
    }
    const downloader = await deps.downloadersRepo.getEnabled(downloaderId)
    if (downloader?.kind !== 'agent') return
    const restored = new Set(pending.map((row) => row.download_id))
    for (const download of await deps.downloadsRepo.listAssigned(downloaderId, ON_NODE_STATUSES)) {
      if (restored.has(download.id)) continue
      try {
        const assignment = await taskAssignment(deps, env, download)
        const current = await deps.downloadsRepo.getAssigned(downloaderId, download.id)
        if (ws.readyState !== WebSocket.OPEN) return
        if (current && ON_NODE_STATUSES.includes(current.status)) ws.send(JSON.stringify(assignment))
      } catch (error) {
        console.warn('Could not restore the node’s download assignment', error)
      }
    }
  }

  private async applyTaskEvent(ws: WebSocket, attachment: AgentSocketAttachment, event: TaskEvent): Promise<void> {
    if (!('downloadId' in event) || event.type === 'task.claim') return
    if (ws.readyState !== WebSocket.OPEN) return
    const { downloaderId } = attachment
    const { deps, env } = await this.runtime()
    const current = await deps.downloadsRepo.getAssigned(downloaderId, event.downloadId)
    if (!current || ws.readyState !== WebSocket.OPEN) return
    if (current.downloaderNodeId && current.downloaderNodeId !== attachment.nodeId) return
    const { userId } = current
    if (isDownloadFinished(current.status)) return
    if (
      event.type !== 'task.abort' &&
      (current.status === 'submitting' ||
        current.status === 'submissionUnknown' ||
        (current.status === 'queued' && current.downloaderNodeId !== attachment.nodeId))
    ) {
      return
    }

    if (event.type === 'task.metadata') {
      const layout = streamLayout(event)
      if (layout) {
        this.ctx.storage.sql.exec(
          'INSERT OR REPLACE INTO stream_layouts (download_id, layout_json) VALUES (?, ?)',
          current.id,
          JSON.stringify(layout),
        )
      }
      const started = await deps.downloadsRepo.update(userId, current.id, current.updatedAt, {
        status: current.status === 'submitted' || current.status === 'queued' ? 'running' : current.status,
        stage: current.stage ?? 'downloading',
        ...(current.downloaderNodeId === null && attachment.nodeId ? { downloaderNodeId: attachment.nodeId } : {}),
        ...(current.error !== null ? { error: null } : {}),
        infoHash:
          typeof event.infoHash === 'string' && event.infoHash.trim() ? event.infoHash.trim() : current.infoHash,
        totalBytes:
          typeof event.totalBytes === 'number' && event.totalBytes >= 0
            ? Math.trunc(event.totalBytes)
            : current.totalBytes,
        resultName: typeof event.name === 'string' && event.name.trim() ? event.name.trim() : current.resultName,
      })
      if (started && layout) this.ctx.waitUntil(this.lookUpFiles(deps, env, started, layout))
      return
    }

    if (event.type === 'progress') {
      const patch = progressPatch(current, event.progress, attachment.nodeId)
      // [spec: downloads/tasks/progress/unchanged-progress-ignored]
      if (changesNothing(current, patch)) return
      const updated = await deps.downloadsRepo.update(userId, current.id, current.updatedAt, patch)
      if (updated) {
        await meterHostedTraffic(deps, {
          downloaderId,
          previous: current,
          next: { downloadedBytes: updated.downloadedBytes, storageUploadedBytes: updated.storageUploadedBytes },
        })
      }
      return
    }

    if (event.type === 'task.paused') {
      await deps.downloadsRepo.update(userId, current.id, current.updatedAt, {
        status: 'paused',
        downloadBps: 0,
        storageUploadBps: 0,
        suspensionCreatedAt: current.suspensionCreatedAt ?? new Date().toISOString(),
      })
      return
    }

    if (event.type === 'task.failed') {
      if (nodeFailureOutcome(event.reason) === 'waiting') {
        this.nodes.delete(current.id)
        await deps.downloadsRepo.update(userId, current.id, current.updatedAt, {
          status: 'submitted',
          stage: null,
          downloaderNodeId: null,
          error: null,
          downloadBps: 0,
          storageUploadBps: 0,
        })
        return
      }
      const failed = await deps.downloadsRepo.update(userId, current.id, current.updatedAt, {
        status: 'failed',
        error: event.error?.trim() || 'Agent task failed.',
        failureCode: event.code ?? null,
        downloadBps: 0,
        storageUploadBps: 0,
      })
      this.releaseStream(current.id)
      await deps.streamBuffer?.deleteDownload(current.id)
      if (failed) await deps.events.publish(downloadFailedOf(failed))
      return
    }

    if (event.type === 'task.abort' || event.type === 'task.cancel') {
      if (event.type === 'task.abort' && current.status === 'queued') {
        await withdrawHostedDownload(deps, current)
      }
      await deps.downloadsRepo.update(userId, current.id, current.updatedAt, {
        status: 'canceled',
        stage: null,
        queueReason: null,
        error: event.reason?.trim() || null,
        downloadBps: 0,
        storageUploadBps: 0,
        cancellationCreatedAt: current.cancellationCreatedAt ?? new Date().toISOString(),
      })
      this.releaseStream(current.id)
      await deps.streamBuffer?.deleteDownload(current.id)
    }
  }

  // [spec: downloads/hash-cache/torrents/torrent-looked-up]
  private async lookUpFiles(deps: AppDeps, env: Env, download: DownloadRecord, layout: StreamLayout): Promise<void> {
    try {
      for (const file of await planTorrentLookUps(deps, storageCredentialsSecret(env), download, layout)) {
        const goesOn = await deps.downloaderHub?.lookUpTorrentFile(download.downloaderId, download.id, file)
        if (!goesOn) return
      }
    } catch (error) {
      const errorClass = error instanceof Error ? error.name : 'UnknownError'
      console.warn(JSON.stringify({ event: 'hash_cache.torrent.failed', downloadId: download.id, errorClass }))
    }
  }

  private readLayout(downloadId: string): StreamLayout | null {
    const row = this.ctx.storage.sql
      .exec<{ layout_json: string }>('SELECT layout_json FROM stream_layouts WHERE download_id = ?', downloadId)
      .toArray()[0]
    return row ? (JSON.parse(row.layout_json) as StreamLayout) : null
  }

  private async waitForPiece(wait: StreamPieceWait): Promise<StreamPieceWaitResult> {
    const stored = this.ctx.storage.sql
      .exec('SELECT 1 FROM stream_pieces WHERE download_id = ? AND piece = ?', wait.downloadId, wait.piece)
      .toArray()
    if (stored.length > 0) return 'stored'
    if (!this.readLayout(wait.downloadId)) return 'released'
    const sockets = await this.socketsFor(wait.downloadId)
    if (sockets.length === 0) return 'offline'

    const message = JSON.stringify({
      type: 'stream.want',
      downloadId: wait.downloadId,
      readerId: wait.readerId,
      fileIdx: wait.fileIdx,
      offset: wait.offset,
      length: wait.length ?? STREAM_READAHEAD_BYTES,
    })
    for (const ws of sockets) ws.send(message)

    const key = `${wait.downloadId}:${wait.piece}`
    return new Promise((resolve) => {
      const waiters = this.waiters.get(key) ?? new Set<PieceWaiter>()
      this.waiters.set(key, waiters)
      const timer = setTimeout(() => settle('timeout'), wait.timeoutMs)
      const settle: PieceWaiter = (result) => {
        clearTimeout(timer)
        waiters.delete(settle)
        if (waiters.size === 0 && this.waiters.get(key) === waiters) this.waiters.delete(key)
        resolve(result)
      }
      waiters.add(settle)
    })
  }

  private wake(key: string, result: StreamPieceWaitResult): void {
    for (const settle of [...(this.waiters.get(key) ?? [])]) settle(result)
  }

  private releaseStream(downloadId: string): void {
    this.ctx.storage.sql.exec('DELETE FROM stream_layouts WHERE download_id = ?', downloadId)
    this.ctx.storage.sql.exec('DELETE FROM stream_pieces WHERE download_id = ?', downloadId)
    for (const key of [...this.waiters.keys()]) {
      if (key.startsWith(`${downloadId}:`)) this.wake(key, 'released')
    }
  }
}

function streamLayout(event: TaskMetadata): StreamLayout | null {
  const { pieceLength, pieceCount, totalBytes, files } = event
  if (
    !Number.isInteger(pieceLength) ||
    !Number.isInteger(pieceCount) ||
    !Number.isInteger(totalBytes) ||
    !Array.isArray(files) ||
    (pieceLength as number) <= 0 ||
    (pieceCount as number) <= 0
  ) {
    return null
  }
  const streamFiles: StreamFile[] = files.map((file) => ({
    fileIdx: file.index,
    path: file.path,
    offset: file.offset,
    length: file.length,
  }))
  return {
    pieceLength: pieceLength as number,
    pieceCount: pieceCount as number,
    totalLength: totalBytes as number,
    files: streamFiles,
  }
}

function attestExpiryMs(ipv4Attest: unknown, ipv6Attest: unknown, fallbackMs: number): number {
  let earliest = fallbackMs
  for (const raw of [ipv4Attest, ipv6Attest]) {
    if (!raw || typeof raw !== 'object') continue
    const ts = (raw as { ts?: unknown }).ts
    if (typeof ts === 'number' && Number.isFinite(ts)) {
      earliest = Math.min(earliest, (ts + 600) * 1000)
    }
  }
  return earliest
}
