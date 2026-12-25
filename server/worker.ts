import { app } from '@server/app'
import { createDeps, resolveRuntimeEnv } from '@server/composition'
import { DownloaderHub } from '@server/durable-objects/downloader-hub'
import { LiveHub } from '@server/durable-objects/live-hub'
import type { Env, RawEnv } from '@server/env'
import { jobHandlers } from '@server/job-handlers'
import { MetadataPendingError } from '@server/kernel/errors'
import { type DownloadReconciliationMessage, processDownloadReconciliation } from '@server/modules/acquisition'
import { metadataCooldownUntil, noteMetadataBusy } from '@server/modules/metadata'
import { deliverNotification, type NotificationDeliveryMessage } from '@server/modules/notifications'
import { FREQUENT_CRON, type JobMessage, runCronTasks, runJob } from '@server/modules/platform'
import { fulfilRequest, type RequestFulfilmentMessage } from '@server/modules/requests'

import { continueTrace } from '@server/observability/trace'
import { isJellyfinPath, jellyfinApp, jellyfinWebResponse, prewarmJellyfinPlayback } from './jellyfin'

export { DownloaderHub, LiveHub }

type QueueMessage = JobMessage | DownloadReconciliationMessage | RequestFulfilmentMessage | NotificationDeliveryMessage

export default {
  async fetch(request: Request, env: RawEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)
    if (
      url.pathname === '/api' ||
      url.pathname.startsWith('/api/') ||
      url.pathname.startsWith('/auth/') ||
      url.pathname.startsWith('/stremio/')
    ) {
      return app.fetch(request, await resolveRuntimeEnv(env, url.origin), ctx)
    }
    if (isJellyfinPath(url.pathname)) {
      const web = jellyfinWebResponse(request)
      if (web) return web
      const resolved = await resolveRuntimeEnv(env, url.origin)
      const response = await jellyfinApp.fetch(request, resolved, ctx)
      prewarmJellyfinPlayback(request, response, resolved, ctx)
      return response
    }

    return env.ASSETS.fetch(request)
  },
  async scheduled(controller: ScheduledController, rawEnv: RawEnv, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      resolveBackgroundEnv(rawEnv).then(async (env) => {
        if (!env) return
        const deps = createDeps(env)
        const frequent = controller.cron === FREQUENT_CRON
        return runCronTasks(deps, jobHandlers(env, deps), frequent ? 'frequent' : 'maintenance')
      }),
    )
  },
  async queue(batch: MessageBatch<QueueMessage>, rawEnv: RawEnv, ctx?: ExecutionContext): Promise<void> {
    const env = await resolveBackgroundEnv(rawEnv)
    if (!env) {
      batch.retryAll({ delaySeconds: 300 })
      return
    }
    for (const message of batch.messages) {
      const trace = continueTrace(message.body)
      const tracedDeps = createDeps(env, trace, ctx && ((work) => ctx.waitUntil(work())))
      if (message.body.type === 'job') {
        try {
          await runJob(tracedDeps, message.body.jobId, jobHandlers(env, tracedDeps, trace))
          message.ack()
        } catch (error) {
          console.error(
            JSON.stringify({
              event: 'job.run.failed',
              jobId: message.body.jobId,
              errorClass: error instanceof Error ? error.name : 'UnknownError',
              traceId: trace.traceId,
              spanId: trace.spanId,
            }),
          )
          message.retry({ delaySeconds: 60 })
        }
        continue
      }
      if (readsMetadata(message.body) && (await deferWhileMetadataBusy(env, tracedDeps, message))) continue

      if ('type' in message.body && message.body.type === 'notification_delivery') {
        try {
          await deliverNotification(tracedDeps, message.body.deliveryId)
          message.ack()
        } catch (error) {
          console.error(
            JSON.stringify({
              event: 'notification.delivery.failed',
              deliveryId: message.body.deliveryId,
              errorClass: error instanceof Error ? error.name : 'UnknownError',
              traceId: trace.traceId,
              spanId: trace.spanId,
            }),
          )
          message.retry({ delaySeconds: 300 })
        }
        continue
      }
      if ('type' in message.body && message.body.type === 'request_fulfilment') {
        try {
          await fulfilRequest(tracedDeps, env, message.body.requestId)
          message.ack()
        } catch (error) {
          if (await deferWhileMetadataBusy(env, tracedDeps, message, error)) continue
          console.error(
            JSON.stringify({
              event: 'request.fulfilment.failed',
              requestId: message.body.requestId,
              errorClass: error instanceof Error ? error.name : 'UnknownError',
              message: error instanceof Error ? error.message : String(error),
              traceId: trace.traceId,
              spanId: trace.spanId,
            }),
          )
          message.retry({ delaySeconds: 300 })
        }
        continue
      }
      if (isDownloadReconciliationMessage(message.body)) {
        try {
          const delaySeconds = await processDownloadReconciliation(tracedDeps, env, message.body)
          if (delaySeconds) {
            await tracedDeps.downloadReconciliationQueue?.enqueue(
              { userId: message.body.userId, downloadId: message.body.downloadId },
              delaySeconds,
            )
          }
          message.ack()
        } catch (error) {
          console.error(
            JSON.stringify({
              event: 'download.reconciliation.failed',
              downloadId: message.body.downloadId,
              errorClass: error instanceof Error ? error.name : 'UnknownError',
              traceId: trace.traceId,
              spanId: trace.spanId,
            }),
          )
          message.retry({ delaySeconds: 60 })
        }
        continue
      }
      message.ack()
    }
  },
}

async function resolveBackgroundEnv(rawEnv: RawEnv): Promise<Env | undefined> {
  const env = await resolveRuntimeEnv(rawEnv)
  if (env.PUBLIC_APP_ORIGIN) return env
  console.warn(JSON.stringify({ event: 'instance.origin.unknown' }))
  return undefined
}

function readsMetadata(message: QueueMessage) {
  return message.type === 'request_fulfilment' && !message.directSong
}

async function deferWhileMetadataBusy(
  env: Env,
  deps: ReturnType<typeof createDeps>,
  message: Message<QueueMessage>,
  error?: unknown,
): Promise<boolean> {
  const now = Date.now()
  let delaySeconds = 60
  try {
    const pending = error instanceof MetadataPendingError ? error : null
    if (error !== undefined && !pending && !(await noteMetadataBusy(deps, error, now))) return false
    const until = pending ? now + pending.retryAfterSeconds * 1000 : await metadataCooldownUntil(deps, now)
    if (until === null) return false
    delaySeconds = Math.min(43_200, Math.ceil((until - now) / 1000))
    await env.JOBS.send(message.body, { delaySeconds })
    message.ack()
  } catch (deferError) {
    console.warn(
      JSON.stringify({
        event: 'metadata.queue.defer_failed',
        messageId: message.id,
        errorClass: deferError instanceof Error ? deferError.name : 'UnknownError',
      }),
    )
    message.retry({ delaySeconds })
  }
  return true
}

function isDownloadReconciliationMessage(message: QueueMessage): message is DownloadReconciliationMessage {
  return 'type' in message && message.type === 'download_reconciliation'
}
