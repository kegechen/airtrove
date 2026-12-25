import { readFileSync } from 'node:fs'
import { app } from '@server/app'
import { describe, expect, it } from 'vitest'
import { BOUNDED_COLLECTIONS, openapiDocument } from './openapi'

const config = { resourceUrl: 'https://airtrove.example/api' }

describe('resource OpenAPI contract', () => {
  const document = openapiDocument(config)
  const paths = document.paths as unknown as Record<string, Record<string, Operation>>
  const operations = Object.entries(paths).flatMap(([path, pathItem]) =>
    Object.entries(pathItem).map(([method, operation]) => ({ path, method, operation })),
  )

  it('uses unique, stable operationIds', () => {
    const operationIds = operations.map(({ operation }) => operation.operationId)
    expect(new Set(operationIds).size).toBe(operationIds.length)
    expect(operationIds.every(Boolean)).toBe(true)
  })

  it('covers every concrete production API route and method', () => {
    const production = new Set(
      app.routes
        .filter(({ method, path }) => method !== 'ALL' && (path === '/api' || path.startsWith('/api/')))
        .map(({ method, path }) => `${method.toLowerCase()} ${normalizePath(path.replace(/^\/api/, '') || '/')}`),
    )
    const documented = new Set(operations.map(({ method, path }) => `${method} ${normalizePath(path)}`))
    expect(documented).toEqual(production)
  })

  it('gives every resource with its own life a top-level address', () => {
    for (const path of Object.keys(paths)) {
      expect(path.startsWith('/metadata/'), path).toBe(false)
      expect(path.startsWith('/notifications/'), path).toBe(false)
      expect(path.startsWith('/music-library/'), path).toBe(false)
      expect(path.startsWith('/book-library/'), path).toBe(false)
      expect(path.startsWith('/playback/'), path).toBe(false)
    }
    const prefixes = ['/storages/', '/downloads/', '/indexers/', '/downloaders/']
    const concrete = Object.keys(paths).filter((path) =>
      prefixes.some((prefix) => path.startsWith(prefix) && !path.slice(prefix.length).startsWith('{')),
    )
    expect(concrete.sort()).toEqual(
      [
        '/storages/zpan/callback',
        '/storages/google-drive/callback',
        '/storages/onedrive/callback',
        '/storages/aliyundrive/callback',
        '/downloaders/joins',
      ].sort(),
    )
  })

  it("gives the member's library, liked songs, calendar, book discovery and connector providers top-level addresses", () => {
    expect(Object.keys(paths).filter((path) => path.startsWith('/library/'))).toEqual([])
    const methods: Record<string, string[]> = {
      '/connector-providers': ['get'],
      '/book-discovery': ['get'],
      '/library-items': ['get'],
      '/library-items/{mediaKey}': ['put', 'delete'],
      '/library-titles': ['get'],
      '/library-states': ['get'],
      '/recent-library-titles': ['get'],
      '/calendar-entries': ['get'],
      '/favorite-songs': ['get'],
      '/favorite-songs/{mediaKey}': ['put', 'delete'],
    }
    for (const [address, expected] of Object.entries(methods)) {
      expect(Object.keys(paths[address]).sort(), address).toEqual(expected.sort())
    }
  })

  it('leaves no word standing beside an id', () => {
    const offenders = new Set<string>()
    const addresses = Object.keys(paths)
    const isParameter = (segment: string) => /^\{.+\}$/.test(segment)
    for (const address of addresses) {
      const segments = address.split('/')
      for (let index = 0; index < segments.length; index += 1) {
        if (!isParameter(segments[index])) continue
        const preceding = segments.slice(0, index).join('/')
        for (const other of addresses) {
          if (other === address) continue
          const otherSegments = other.split('/')
          if (otherSegments.length <= index) continue
          if (otherSegments.slice(0, index).join('/') !== preceding) continue
          if (isParameter(otherSegments[index])) continue
          offenders.add(other)
        }
      }
    }
    expect([...offenders].sort()).toEqual(
      [
        '/storages/zpan/callback',
        '/storages/google-drive/callback',
        '/storages/onedrive/callback',
        '/storages/aliyundrive/callback',
        '/downloaders/joins',
        '/play-addresses/{ticket}/hls/{part}',
      ].sort(),
    )
  })

  it('tags every operation, and authenticates every protected one by the account session alone [spec: auth/agent-tokens-refused]', () => {
    for (const { operation } of operations) {
      expect(operation.tags?.length).toBeGreaterThan(0)
      for (const requirement of operation.security ?? []) {
        expect(Object.keys(requirement)).not.toContain('oidcDpop')
      }
    }
    expect(Object.keys(document.components.securitySchemes)).toEqual([
      'accountSession',
      'apiKey',
      'nodeDpop',
      'uploadBearer',
    ])
    expect(paths['/library-items'].get.security).toEqual([{ accountSession: [] }])
    expect(paths['/downloads'].post.security).toEqual([{ accountSession: [] }])
  })

  it('describes external ids on music details, tracks and credits', () => {
    const schemas = document.components.schemas
    const externalIds = { $ref: '#/components/schemas/MusicExternalIds' }
    expect(schemas.MusicExternalIds).toMatchObject({
      type: 'array',
      items: {
        type: 'object',
        required: ['source', 'type', 'id'],
        properties: { source: { type: 'string' }, type: { type: 'string' }, id: { type: 'string' } },
      },
    })
    expect(schemas.MusicExternalIds).not.toHaveProperty('minItems')
    for (const schema of [
      schemas.Album.allOf[1],
      schemas.AlbumEdition.allOf[1],
      schemas.Recording,
      schemas.MusicArtist,
      schemas.MusicTrack,
    ]) {
      expect(schema).toMatchObject({
        required: expect.arrayContaining(['externalIds']),
        properties: { externalIds },
      })
    }
    for (const schema of [schemas.MusicCatalogSummary, schemas.Recording, schemas.MusicTrack]) {
      expect(schema.properties.artists.items).toEqual({ $ref: '#/components/schemas/MusicArtistCredit' })
    }
    expect(schemas.MusicArtistCredit.properties.externalIds).toEqual(externalIds)
    expect(schemas.MusicArtistCredit.required).not.toContain('externalIds')
    expect(JSON.stringify(schemas)).not.toMatch(/"musicbrainz(?:Artist|Recording|ReleaseGroup)"/)
  })

  it('declares pagination, idempotency, and Problem Details', () => {
    expect(document.info.version).toBe('2.0.0')
    expect(document.servers).toEqual([{ url: config.resourceUrl }])
    expect(document.components.parameters.IdempotencyKey.required).toBe(true)
    expect(document.components.parameters.Traceparent.required).toBe(false)
    expect(document.components.parameters.Tracestate.required).toBe(false)
    expect(document.components.schemas.Problem.required).toEqual(
      expect.arrayContaining(['type', 'title', 'status', 'detail', 'instance']),
    )
    expect(paths['/connector-sync-jobs'].post.parameters).toEqual(
      expect.arrayContaining([{ $ref: '#/components/parameters/IdempotencyKey' }]),
    )
    expect(paths['/downloads'].post.parameters).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'Idempotency-Key', required: false })]),
    )
    expect(paths['/downloads'].get.parameters).toEqual(
      expect.arrayContaining([{ $ref: '#/components/parameters/Page' }, { $ref: '#/components/parameters/PageSize' }]),
    )
    expect(document.components.schemas.ScreenTitleSummary.properties).toHaveProperty('mediaKey')
    expect(document.components.schemas.CreateDownload.required).toEqual(['resourceRef'])
    expect(document.components.schemas.CreateDownload.properties).toHaveProperty('downloaderId')
    expect(document.components.schemas.Download.oneOf).toEqual([
      { $ref: '#/components/schemas/LocalDownload' },
      { $ref: '#/components/schemas/RemoteDownload' },
    ])
    expect(paths).not.toHaveProperty('/download-links')
    expect(paths['/downloads/{downloadId}/content'].get.security).toEqual([])
    expect(parameter(paths['/downloads/{downloadId}'].get, 'downloadId').schema).toEqual({
      type: 'string',
      minLength: 1,
    })
    expect(document.components.schemas.Torrent.properties).not.toHaveProperty('resourceRef')
    expect(document.components.schemas.Torrent.properties).not.toHaveProperty('magnetUrl')
    expect(document.components.schemas.Torrent.properties).not.toHaveProperty('downloadUrl')
    expect(document.components.schemas.Torrent.properties).not.toHaveProperty('infoHash')
    expect(document.components.schemas.Torrent.properties).not.toHaveProperty('indexer')
    expect(document.components.schemas.Torrent.required).toEqual(
      expect.arrayContaining(['quality', 'availability', 'links']),
    )
    expect(document.components.schemas.TorrentResourceRef.properties).toHaveProperty('resourceRef')
    expect(paths['/torrents/{torrentId}'].get.operationId).toBe('getTorrent')
    expect(document.components.schemas.TorrentQuality.required).toEqual(
      expect.arrayContaining(['resolution', 'source', 'tier', 'warnings']),
    )
    expect(document.components.schemas.TorrentFull.properties).toHaveProperty('seeders')
    expect(document.components.schemas.TorrentFull.properties).toHaveProperty('indexer')
    expect(document.components.schemas.TorrentFull.properties).not.toHaveProperty('resourceRef')
    expect(paths['/torrents'].get.parameters).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'view' })]),
    )
    expect(paths).not.toHaveProperty('/release-search-jobs')
    expect(paths).not.toHaveProperty('/release-search-results/{releaseSearchResultId}')
    expect(paths).not.toHaveProperty('/download-tasks')
    expect(paths).not.toHaveProperty('/download-destinations')
    expect(document.components.schemas).not.toHaveProperty('SessionPayload')
    expect(document.components.responses.Unauthorized.headers).toHaveProperty('WWW-Authenticate', {
      $ref: '#/components/headers/Challenge',
    })
    expect(document.components.responses.Forbidden.headers).not.toHaveProperty('WWW-Authenticate')
    expect(paths['/library-items'].get.responses?.['401']).toEqual({
      $ref: '#/components/responses/Unauthorized',
    })
  })

  it('pages every collection that can grow, and names what bounds each one that is returned whole', () => {
    const schemas = document.components.schemas as Record<string, { properties?: Record<string, unknown> }>
    const unpaged: string[] = []
    for (const [path, item] of Object.entries(paths)) {
      const get = item.get
      if (!get || /\}$/.test(path)) continue
      const schema = get.responses?.['200']?.content?.['application/json']?.schema
      const ref = schema?.$ref?.split('/').pop()
      const body = ref ? schemas[ref] : (schema as { properties?: Record<string, unknown> } | undefined)
      if (!body?.properties?.items) continue
      const names = new Set(
        get.parameters.map((value) => {
          const candidate = value as { name?: string; $ref?: string }
          if (candidate.name) return candidate.name
          const component = candidate.$ref?.split('/').pop() ?? ''
          return (document.components.parameters as Record<string, { name: string }>)[component]?.name
        }),
      )
      const paged = names.has('page') && names.has('pageSize')
      if (paged === Boolean(BOUNDED_COLLECTIONS[path])) unpaged.push(path)
    }
    expect(unpaged).toEqual([])
    for (const path of Object.keys(BOUNDED_COLLECTIONS)) expect(paths[path]?.get, path).toBeDefined()
  })

  it('documents public response headers and browser query constraints precisely', () => {
    for (const path of ['/', '/health', '/openapi.json', '/docs']) {
      expect(paths[path].get.responses?.['200'].headers).not.toHaveProperty('API-Version')
      expect(paths[path].get.responses).not.toHaveProperty('401')
      expect(paths[path].get.parameters).toEqual(
        expect.arrayContaining([
          { $ref: '#/components/parameters/Traceparent' },
          { $ref: '#/components/parameters/Tracestate' },
        ]),
      )
    }
    expect(paths['/docs'].get.security).toEqual([])
    expect(paths['/docs'].get.responses?.['200'].content).toHaveProperty('text/html')
    expect(document.components.responses.PublicBadRequest.headers).not.toHaveProperty('API-Version')
    expect(document.components.responses.PublicInternalError.headers).not.toHaveProperty('API-Version')
    expect(paths['/catalog/albums'].get.description).toMatch(/at least one of q, artist, title, genre, or year/i)
    expect(paths['/catalog/albums'].get['x-query-constraint']).toEqual({
      atLeastOne: ['q', 'artist', 'title', 'genre', 'year'],
    })
    expect(parameter(paths['/catalog/movies'].get, 'year').schema.maximum).toBe(new Date().getUTCFullYear() + 2)
  })

  it('says removing a list withdraws the requests its sync made that have not started downloading', () => {
    const operation = paths['/import-lists/{id}'].delete
    expect(`${operation.summary ?? ''} ${operation.description ?? ''}`).toMatch(/withdraw/i)
    expect(operation.summary).toMatch(/requests/i)
    const written = JSON.parse(readFileSync(new URL('../../docs/openapi.json', import.meta.url), 'utf8')) as {
      paths: Record<string, Record<string, Operation>>
    }
    const generated = openapiDocument({ resourceUrl: 'https://app.example.test/api' })
    const generatedPaths = generated.paths as unknown as Record<string, Record<string, Operation>>
    expect(written.paths['/import-lists/{id}']?.delete).toEqual(generatedPaths['/import-lists/{id}']?.delete)
  })

  it('describes downloaders without the endpoint and credentials nodes never had', () => {
    const schemas = document.components.schemas as unknown as Record<
      string,
      { properties?: Record<string, unknown>; required?: string[] }
    >
    for (const name of ['Downloader', 'DownloaderInput', 'DownloaderPatch']) {
      for (const field of ['endpoint', 'credentials', 'configuredCredentials']) {
        expect(schemas[name]?.properties, `${name}.${field}`).not.toHaveProperty(field)
      }
    }
    expect(schemas.DownloaderInput?.required).toEqual(['kind', 'options', 'enabled'])
    const written = JSON.parse(readFileSync(new URL('../../docs/openapi.json', import.meta.url), 'utf8')) as {
      components: { schemas: Record<string, unknown> }
    }
    const generated = openapiDocument({ resourceUrl: 'https://app.example.test/api' })
    for (const name of ['Downloader', 'DownloaderInput', 'DownloaderPatch'] as const) {
      expect(written.components.schemas[name]).toEqual(generated.components.schemas[name])
    }
  })

  it('describes download lifecycle and audio semantically', () => {
    expect(paths).not.toHaveProperty('/downloads/events')
    expect(paths).not.toHaveProperty('/music-download-tasks')
    expect(paths['/downloads/{downloadId}/suspension']).toHaveProperty('put')
    expect(paths['/downloads/{downloadId}/suspension']).toHaveProperty('delete')
    expect(paths['/downloads/{downloadId}/cancellation']).toHaveProperty('put')

    expect(paths).not.toHaveProperty('/music/tracks/{id}/content')

    expect(parameter(paths['/catalog/movies/{id}'].get, 'id').schema).toEqual({ type: 'integer', minimum: 1 })
    expect(parameter(paths['/catalog/series/{id}/seasons/{seasonNumber}'].get, 'seasonNumber').schema).toEqual({
      type: 'integer',
      minimum: 0,
    })
    const amid = '019ff41a-7da6-708f-8b05-44d4d0373681'
    const author = new RegExp(String(parameter(paths['/catalog/book-authors/{id}'].get, 'id').schema.pattern))
    for (const id of [amid, 'ol-OL1A', 'OL1A', 'douban-1']) expect(id).toMatch(author)
    const work = new RegExp(String(parameter(paths['/catalog/books/{mediaKey}'].get, 'mediaKey').schema.pattern))
    for (const key of ['openlibrary:work:OL1W', 'isbn:book:9780441172719', 'doubanbook:book:1'])
      expect(key).toMatch(work)
    for (const [path, kind] of [
      ['/catalog/books/{mediaKey}', 'book'],
      ['/catalog/books/{mediaKey}/editions', 'book'],
      ['/catalog/albums/{mediaKey}', 'album'],
      ['/catalog/recordings/{mediaKey}', 'song'],
      ['/catalog/artists/{mediaKey}', 'artist'],
    ] as const) {
      const pattern = new RegExp(String(parameter(paths[path].get, 'mediaKey').schema.pattern))
      expect(`airmeta:${kind}:${amid}`).toMatch(pattern)
      expect(`airmeta:${kind}:am-${amid}`).toMatch(pattern)
      expect(`airmeta:${kind}:a74b1b7f-71a5-4011-9441-d0b5e4122711`).not.toMatch(pattern)
    }
    expect(parameter(paths['/catalog/album-editions/{mediaKey}'].get, 'mediaKey').schema.pattern).toMatch(
      /^\^musicbrainz:release:/,
    )

    expect(parameter(paths['/catalog/books'].get, 'q').required).toBe(false)
    expect(paths['/catalog/books'].get.description).toMatch(/exactly one of q, subject or author/)
    expect(parameter(paths['/catalog/movies'].get, 'ratingGte').schema).toMatchObject({
      minimum: 0,
      maximum: 10,
    })
    expect(paths['/downloaders'].post.requestBody?.content['application/json'].schema.$ref).toBe(
      '#/components/schemas/DownloaderInput',
    )
    expect(paths['/downloaders/{id}'].patch.parameters).not.toContainEqual({
      $ref: '#/components/parameters/IfMatch',
    })
    expect(paths['/downloaders/{id}'].patch.requestBody?.content).toEqual({
      'application/merge-patch+json': { schema: { $ref: '#/components/schemas/DownloaderPatch' } },
    })
    expect(paths['/downloaders/{id}'].patch.responses).not.toHaveProperty('412')
    expect(paths['/downloaders/{id}'].patch.responses).not.toHaveProperty('428')

    for (const { operation } of operations) {
      for (const response of Object.values(operation.responses ?? {})) {
        const jsonSchema = response.content?.['application/json']?.schema
        expect(jsonSchema?.$ref).not.toBe('#/components/schemas/SessionPayload')
      }
      for (const mediaType of Object.values(operation.requestBody?.content ?? {})) {
        expect(mediaType.schema.$ref).not.toBe('#/components/schemas/SessionPayload')
      }
    }
  })
})

interface Operation {
  operationId: string
  summary?: string
  description?: string
  'x-query-constraint'?: { atLeastOne: string[] }
  tags?: string[]
  security?: Array<Record<string, string[]>>
  parameters: object[]
  requestBody?: { content: Record<string, { schema: { $ref?: string } }> }
  responses?: Record<
    string,
    { headers?: Record<string, object>; content?: Record<string, { schema: { $ref?: string } }> }
  >
}

function parameter(operation: Operation, name: string) {
  const value = operation.parameters.find((candidate) => 'name' in candidate && candidate.name === name)
  if (!value || !('schema' in value)) throw new Error(`Missing ${name} parameter`)
  return value as { required?: boolean; schema: Record<string, unknown> }
}

function normalizePath(path: string) {
  return path.replaceAll(/:[^/]+|\{[^}]+\}/g, '{}')
}
