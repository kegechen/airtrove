import { describe, expect, it, vi } from 'vitest'
import type { Env } from './env'
import { prewarmJellyfinPlayback } from './jellyfin'

const fakeEnv = {} as Env

function runPrewarm(request: Request, response: Response, warm = vi.fn(async () => {})) {
  const tasks: Promise<unknown>[] = []
  prewarmJellyfinPlayback(request, response, fakeEnv, { waitUntil: (promise) => tasks.push(promise) }, warm)
  return { tasks, warm }
}

describe('prewarmJellyfinPlayback', () => {
  it('prewarms the selected MediaSource ETag on 200 JSON PlaybackInfo responses', async () => {
    const request = new Request('https://app.test/jellyfin/Items/item-1/PlaybackInfo?mediasourceid=file-2', {
      method: 'POST',
    })
    const response = Response.json({
      MediaSources: [
        { Id: 'item-1', ETag: 'file-1' },
        { Id: 'file-2', ETag: 'file-2' },
      ],
    })
    const { tasks, warm } = runPrewarm(request, response)
    expect(tasks).toHaveLength(1)
    await Promise.all(tasks)
    expect(warm).toHaveBeenCalledExactlyOnceWith('file-2', fakeEnv)
    // Original response body remains readable for the caller.
    await expect(response.json()).resolves.toMatchObject({ MediaSources: expect.any(Array) })
  })

  it('falls back to the first MediaSource and skips LiveTV sources without ETag', async () => {
    const first = runPrewarm(
      new Request('https://app.test/jellyfin/items/item-1/playbackinfo', { method: 'GET' }),
      Response.json({ MediaSources: [{ Id: 'item-1', ETag: 'file-1' }] }),
    )
    await Promise.all(first.tasks)
    expect(first.warm).toHaveBeenCalledExactlyOnceWith('file-1', fakeEnv)

    const liveTv = runPrewarm(
      new Request('https://app.test/jellyfin/Items/ch-1/PlaybackInfo', { method: 'POST' }),
      Response.json({ MediaSources: [{ Id: 'ch-1', IsInfiniteStream: true }] }),
    )
    await Promise.all(liveTv.tasks)
    expect(liveTv.warm).not.toHaveBeenCalled()
  })

  it('ignores HEAD, non-200, non-JSON, and non-PlaybackInfo responses', () => {
    for (const [request, response] of [
      [new Request('https://app.test/jellyfin/Items/item-1/PlaybackInfo', { method: 'HEAD' }), Response.json({})],
      [
        new Request('https://app.test/jellyfin/Items/item-1/PlaybackInfo', { method: 'POST' }),
        Response.json({ error: 'Unauthorized' }, { status: 401 }),
      ],
      [
        new Request('https://app.test/jellyfin/Items/item-1/PlaybackInfo', { method: 'POST' }),
        new Response('ok', { headers: { 'Content-Type': 'text/plain' } }),
      ],
      [new Request('https://app.test/jellyfin/System/Info/Public', { method: 'GET' }), Response.json({})],
    ] as const) {
      const { tasks, warm } = runPrewarm(request, response)
      expect(tasks).toHaveLength(0)
      expect(warm).not.toHaveBeenCalled()
    }
  })

  it('logs a warning without rejecting when prewarming fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const { tasks } = runPrewarm(
        new Request('https://app.test/jellyfin/Items/item-1/PlaybackInfo', { method: 'POST' }),
        Response.json({ MediaSources: [{ Id: 'item-1', ETag: 'file-1' }] }),
        vi.fn(async () => {
          throw new Error('upstream down')
        }),
      )
      await expect(Promise.all(tasks)).resolves.toBeDefined()
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('"event":"jellyfin.prewarm.failed"'))
    } finally {
      warn.mockRestore()
    }
  })
})
