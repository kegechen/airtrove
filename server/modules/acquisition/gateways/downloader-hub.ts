import type { StreamLayout } from '../domain/download-stream'
import type { NodeRpcAnswer } from '../domain/node-rpc'
import type {
  AgentTaskAssignment,
  DownloaderHubGateway,
  DownloaderHubStatus,
  LanNodeRpcResult,
  StreamPieceWaitResult,
} from '../ports'

export function createDownloaderHubGateway(namespace: DurableObjectNamespace): DownloaderHubGateway {
  return {
    async getStatus(downloaderId) {
      const stub = namespace.get(namespace.idFromName(downloaderId))
      const response = await stub.fetch('https://downloader-hub.internal/status')
      if (!response.ok) {
        return { online: false, connectionCount: 0, connectedAt: null, lastSeenAt: null, agentVersion: null }
      }
      return (await response.json()) as DownloaderHubStatus
    },

    async callNode(downloaderId, downloadId, calls, timeoutMs) {
      const response = await post(hub(namespace, downloaderId), '/rpc', { downloadId, calls, timeoutMs })
      return (await response.json()) as NodeRpcAnswer
    },

    async callLanNode(downloaderId, method, params, timeoutMs) {
      const response = await post(hub(namespace, downloaderId), '/lan/rpc', { method, params, timeoutMs })
      return (await response.json()) as LanNodeRpcResult
    },

    async assignTask(downloaderId, assignment: AgentTaskAssignment) {
      const stub = namespace.get(namespace.idFromName(downloaderId))
      const response = await stub.fetch('https://downloader-hub.internal/dispatch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(assignment),
      })
      if (!response.ok) {
        throw new Error(`DownloaderHub dispatch failed with HTTP ${response.status}.`)
      }
      return (await response.json()) as { delivered: boolean; queued: boolean }
    },

    async cancelTask(downloaderId, downloadId, reason) {
      const stub = namespace.get(namespace.idFromName(downloaderId))
      const response = await stub.fetch('https://downloader-hub.internal/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ downloadId, reason }),
      })
      if (!response.ok) {
        throw new Error(`DownloaderHub cancel failed with HTTP ${response.status}.`)
      }
      return (await response.json()) as { delivered: boolean }
    },

    async abortTask(downloaderId, downloadId, reason) {
      const stub = namespace.get(namespace.idFromName(downloaderId))
      const response = await stub.fetch('https://downloader-hub.internal/abort', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ downloadId, reason }),
      })
      if (!response.ok) {
        throw new Error(`DownloaderHub abort failed with HTTP ${response.status}.`)
      }
      return (await response.json()) as { delivered: boolean }
    },

    async pauseTask(downloaderId, downloadId) {
      const response = await post(hub(namespace, downloaderId), '/pause', { downloadId })
      return (await response.json()) as { delivered: boolean }
    },

    async getStreamLayout(downloaderId, downloadId) {
      const response = await hub(namespace, downloaderId).fetch(
        `https://downloader-hub.internal/stream/layout?downloadId=${encodeURIComponent(downloadId)}`,
      )
      if (response.status === 404) return null
      if (!response.ok) throw new Error(`DownloaderHub stream layout failed with HTTP ${response.status}.`)
      return (await response.json()) as StreamLayout
    },

    async lookUpTorrentFile(downloaderId, downloadId, file) {
      const response = await post(hub(namespace, downloaderId), '/torrent/look-up', { downloadId, file })
      return ((await response.json()) as { goesOn: boolean }).goesOn
    },

    async waitForPiece(downloaderId, input) {
      const response = await post(hub(namespace, downloaderId), '/stream/wait', input)
      return ((await response.json()) as { result: StreamPieceWaitResult }).result
    },

    async pieceStored(downloaderId, downloadId, piece) {
      await post(hub(namespace, downloaderId), '/stream/piece', { downloadId, piece })
    },

    async releaseStream(downloaderId, downloadId) {
      await post(hub(namespace, downloaderId), '/stream/release', { downloadId })
    },

    async closeSessions(downloaderId, keyThumbprint) {
      await post(hub(namespace, downloaderId), '/close', { keyThumbprint })
    },
  }
}

function hub(namespace: DurableObjectNamespace, downloaderId: string) {
  return namespace.get(namespace.idFromName(downloaderId))
}

async function post(stub: DurableObjectStub, path: string, body: unknown): Promise<Response> {
  const response = await stub.fetch(`https://downloader-hub.internal${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error(`DownloaderHub ${path} failed with HTTP ${response.status}.`)
  return response
}
