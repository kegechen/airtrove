import { ResourceConflictError, ResourceNotFoundError } from '@server/kernel/errors'
import { createMemoryUserSettings } from '@server/modules/identity/testing'
import { createMemorySiteSettings } from '@server/modules/platform'
import type { Deps } from '@server/modules/views/usecases/deps'
import { bookWork } from '@server/test-support/composed-books'
import { testMediaKinds } from '@server/test-support/media-kinds'
import { airMetaKey } from '@shared/media-key'
import type { MediaSearchItem } from '@shared/types/metadata'
import { describe, expect, it, vi } from 'vitest'
import { episodeKey, movieKey, PROVIDERS, seriesKey } from '../domain/item-keys'
import type { FilePlacement, StorageScanFileRecord, StoredObject, UnidentifiedFilesRepo } from '../ports'
import { scannedFiles } from '../repos/scanned-files'
import { listUnidentifiedFiles, matchScanFile, scanFileCandidates, skipScanFile } from './scan-matches'

function scanFile(overrides: Partial<StorageScanFileRecord> = {}): StorageScanFileRecord {
  return {
    id: 'file-1',
    scanId: 'scan-1',
    storageId: 'storage-1',
    objectKey: 'Movies/Zone.of.Interest.2023.mkv',
    path: 'Movies/Zone.of.Interest.2023.mkv',
    name: 'Zone.of.Interest.2023.mkv',
    revision: null,
    sizeBytes: 14_000,
    collectionType: 'movies',
    status: 'unidentified',
    reason: 'no_match',
    error: null,
    guess: { title: 'Zone of Interest', creator: null, year: 2023, seasonNumber: null, episodeNumber: null },
    guessed: false,
    media: null,
    match: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function fakeDeps(files: StorageScanFileRecord[], search: MediaSearchItem[] = []) {
  const rows = new Map(files.map((file) => [file.id, file]))
  const repo: UnidentifiedFilesRepo = {
    markListed: async () => new Map(),
    forgetMissing: async () => {},
    record: vi.fn(async () => true),
    get: async (id) => rows.get(id) ?? null,
    list: vi.fn(async ({ status, reason, limit, offset }) => {
      const kept = [...rows.values()].filter((file) => file.status === status && file.reason === reason)
      return { items: kept.slice(offset, offset + limit), total: kept.length }
    }),
    countByStorage: vi.fn(async () => ({})),
    forget: vi.fn(async () => {}),
    inFolder: async ({ storageId, collectionType, folder }) =>
      [...rows.values()].filter(
        (file) =>
          file.storageId === storageId &&
          file.collectionType === collectionType &&
          file.status === 'unidentified' &&
          file.reason === 'no_match' &&
          file.path.slice(0, file.path.lastIndexOf('/')) === folder,
      ),
    resolve: vi.fn(async (id, patch) => {
      const row = rows.get(id)
      if (row?.status !== 'unidentified' || row.reason !== 'no_match') return false
      rows.set(id, { ...row, status: patch.status, match: patch.match })
      return true
    }),
  }
  const catalog = {
    knows: vi.fn(async () => false),
    file: vi.fn(async (_placement: FilePlacement, _object: StoredObject) => ({ id: 'library-file' })),
  }
  const provider = {
    search: vi.fn(async () => search),
    details: vi.fn(
      async (_source: unknown, kind: string, id: number) =>
        ({
          kind,
          id,
          title: 'Title',
          releaseYear: '2023',
          rating: null,
          status: null,
          ids: { imdb: 'tt7160372' },
        }) as never,
    ),
    titleFacts: vi.fn(async () => ({ collectionId: null })),
    season: vi.fn(async () => ({ title: 'Season 1', overview: '', posterUrl: null, airDate: null, episodes: [] })),
  }
  const deps = {
    siteSettings: createMemorySiteSettings(),
    userSettings: createMemoryUserSettings(),
    unidentifiedFilesRepo: repo,
    libraryCatalog: catalog,
    mediaProvider: provider,
    mediaSourcesRepo: { findEnabled: async () => null },
    metadataCloud: { baseUrl: () => 'https://tmdb-proxy.example.test/3', providers: async () => ['tmdb'] },
    mediaKinds: testMediaKinds,
  } as unknown as Deps
  return { deps, rows, repo, catalog, provider }
}

const result = (id: number, title: string, year: string): MediaSearchItem => ({
  id,
  kind: 'movie',
  title,
  originalTitle: title,
  overview: '',
  posterUrl: `https://image.tmdb.org/t/p/w342/${id}.jpg`,
  backdropUrl: null,
  releaseYear: year,
  rating: null,
  genres: [],
})

describe('scan matches', () => {
  it('lists the unidentified files and guesses each from a TMDB search for its title', async () => {
    const { deps, provider } = fakeDeps(
      [
        scanFile(),
        scanFile({ id: 'file-2', status: 'skipped' }),
        scanFile({ id: 'file-3', reason: 'failed', error: 'offline' }),
      ],
      [
        result(1, 'Other', '2023'),
        result(467244, 'The Zone of Interest', '2023'),
        result(2, 'Zone of Interest', '2023'),
      ],
    )
    const listed = await listUnidentifiedFiles(deps, { page: { page: 1, pageSize: 20 } })
    expect(listed.items.map((file) => file.id)).toEqual(['file-1'])
    expect(listed.total).toBe(1)

    const candidates = await scanFileCandidates(deps, 'file-1')
    expect(provider.search).toHaveBeenCalledWith(expect.anything(), 'Zone of Interest')
    expect(candidates[0]).toMatchObject({ media: { id: 2 }, reason: 'title_and_year', best: true })
    expect(candidates.map((candidate) => (candidate.kind === 'video' ? candidate.media.id : null))).toEqual([
      2, 1, 467244,
    ])
  })

  it('does not search for a file whose name gave no title', async () => {
    const { deps, provider } = fakeDeps([
      scanFile({ guess: { title: ' ', creator: null, year: null, seasonNumber: null, episodeNumber: null } }),
    ])
    expect(await scanFileCandidates(deps, 'file-1')).toEqual([])
    expect(provider.search).not.toHaveBeenCalled()
  })

  it('matches a file: it files the file in the library as the title', async () => {
    const { deps, rows, catalog } = fakeDeps([scanFile()])
    const matched = await matchScanFile(deps, 'file-1', { kind: 'movie', tmdbId: 467244 }, 50)

    expect(matched).toMatchObject({ status: 'matched', match: { kind: 'movie', tmdbId: 467244 } })
    expect(catalog.file).toHaveBeenCalledWith(
      {
        collection: 'movies',
        items: [
          expect.objectContaining({
            key: movieKey(467244),
            externalIds: [{ provider: PROVIDERS.imdb, externalId: 'tt7160372' }],
          }),
        ],
      },
      {
        storageId: 'storage-1',
        key: 'Movies/Zone.of.Interest.2023.mkv',
        path: 'Movies/Zone.of.Interest.2023.mkv',
        name: 'Zone.of.Interest.2023.mkv',
        sizeBytes: 14_000,
      },
    )
    expect(rows.get('file-1')?.status).toBe('matched')
    await expect(matchScanFile(deps, 'file-1', { kind: 'movie', tmdbId: 1 })).rejects.toBeInstanceOf(
      ResourceConflictError,
    )
  })

  it('matches an episode under its series', async () => {
    const { deps, catalog } = fakeDeps([scanFile({ collectionType: 'tvshows', name: 'S01E03.mkv' })])
    await matchScanFile(deps, 'file-1', { kind: 'tv', tmdbId: 95396, seasonNumber: 1, episodeNumber: 3 })
    const [placement] = catalog.file.mock.calls[0] ?? []
    expect(placement?.collection).toBe('tvshows')
    expect(placement?.items.map((item) => item.key)).toEqual([
      seriesKey(95396),
      { type: 'Season', series: { provider: PROVIDERS.tmdbTv, externalId: '95396' }, seasonNumber: 1 },
      episodeKey(95396, 1, 3),
    ])
  })

  it('rejects stale manual actions while a file is waiting for a retry', async () => {
    const { deps, catalog, repo } = fakeDeps([scanFile({ reason: 'failed', error: 'offline' })])
    await expect(scanFileCandidates(deps, 'file-1')).rejects.toBeInstanceOf(ResourceConflictError)
    await expect(skipScanFile(deps, 'file-1')).rejects.toBeInstanceOf(ResourceConflictError)
    await expect(matchScanFile(deps, 'file-1', { kind: 'movie', tmdbId: 1 })).rejects.toBeInstanceOf(
      ResourceConflictError,
    )
    expect(catalog.file).not.toHaveBeenCalled()
    expect(repo.resolve).not.toHaveBeenCalled()
  })

  it('skips a file, and refuses a file that is missing or was resolved meanwhile', async () => {
    const { deps, rows, repo } = fakeDeps([scanFile()])
    expect(await skipScanFile(deps, 'file-1', 9)).toMatchObject({ status: 'skipped', updatedAt: 9 })
    expect(rows.get('file-1')?.status).toBe('skipped')
    await expect(skipScanFile(deps, 'missing')).rejects.toBeInstanceOf(ResourceNotFoundError)
    await expect(scanFileCandidates(deps, 'file-1')).rejects.toBeInstanceOf(ResourceConflictError)

    rows.set('file-1', scanFile())
    vi.mocked(repo.resolve).mockResolvedValue(false)
    await expect(skipScanFile(deps, 'file-1')).rejects.toBeInstanceOf(ResourceConflictError)
    await expect(matchScanFile(deps, 'file-1', { kind: 'movie', tmdbId: 1 })).rejects.toBeInstanceOf(
      ResourceConflictError,
    )
  })

  it('matches the other unidentified tracks of an album folder with the one matched [spec: library/match-folder]', async () => {
    const albumKey = airMetaKey('album', 'mb-b1392450-e666-3926-a536-22c65f834433')
    const track = (id: string, path: string) =>
      scanFile({ id, path, objectKey: path, name: path.split('/').pop() ?? path, collectionType: 'music' })
    const { deps, rows, catalog } = fakeDeps([
      track('file-1', 'Music/Radiohead/OK Computer/01 Airbag.flac'),
      track('file-2', 'Music/Radiohead/OK Computer/02 Paranoid Android.flac'),
      track('file-3', 'Music/Radiohead/Kid A/01 Everything.flac'),
      track('file-4', 'Music/Radiohead/OK Computer/02.flac'),
      track('file-5', 'Music/Radiohead/OK Computer/01 Airbag (Karaoke Version).flac'),
    ])
    const tracks = [
      { discNumber: 1, trackNumber: 1, title: 'Airbag', songKey: null, durationMs: null },
      { discNumber: 1, trackNumber: 2, title: 'Paranoid Android', songKey: null, durationMs: null },
    ]
    Object.assign(deps, {
      musicDetail: {
        album: async () => ({
          albumId: albumKey.split(':').at(-1),
          idAliases: [],
          externalIds: [],
          title: 'OK Computer',
          artist: 'Radiohead',
          artists: [],
          preferredRelease: {},
          coverArt: {},
          media: [
            {
              position: 1,
              tracks: tracks.map((track) => ({ position: track.trackNumber, title: track.title, lengthMs: null })),
            },
          ],
        }),
      },
      musicLibraryRepo: {
        findAlbum: async () => ({
          itemId: 'album',
          albumKey,
          title: 'OK Computer',
          artist: 'Radiohead',
          artistKey: null,
          releaseYear: '1997',
          coverUrl: null,
          genres: [],
          tracks,
        }),
      },
    })

    await matchScanFile(deps, 'file-1', { kind: 'album', mediaKey: albumKey })

    expect(catalog.file.mock.calls.map(([placement]) => placement.items.at(-1)?.card?.title)).toEqual([
      'Airbag',
      'Paranoid Android',
    ])
    expect([...rows.values()].map((file) => [file.id, file.status])).toEqual([
      ['file-1', 'matched'],
      ['file-2', 'matched'],
      ['file-3', 'unidentified'],
      ['file-4', 'unidentified'],
      ['file-5', 'unidentified'],
    ])
    await matchScanFile(deps, 'file-4', { kind: 'album', mediaKey: albumKey })
    expect(rows.get('file-4')?.status).toBe('matched')
    expect(rows.get('file-5')?.status).toBe('unidentified')
  })

  it('refuses a match the file cannot be filed as', async () => {
    const { deps } = fakeDeps([
      scanFile({ collectionType: 'music', path: 'Music/A/01.flac', objectKey: 'Music/A/01.flac' }),
    ])
    await expect(matchScanFile(deps, 'file-1', { kind: 'album', mediaKey: 'tmdb:movie:1' })).rejects.toBeInstanceOf(
      ResourceConflictError,
    )
  })

  it('guesses a book by the ISBN in its name, and otherwise by its title with its author [spec: library/scan-music-and-books]', async () => {
    const work = (id: string, title: string, author: string, localizedTitle: string | null = null) => ({
      airmetaId: `ol-${id}`,
      work: id,
      title,
      localizedTitle,
      authors: [{ airmetaId: null, id: null, name: author }],
      languages: [],
      firstPublishYear: 1965,
      coverUrl: null,
      isbns13: [],
    })
    const read = vi.fn(async (kind: string, path: string, params: URLSearchParams) => {
      if (kind === 'work')
        return {
          ...work('OL893415W', 'Dune', 'Frank Herbert'),
          requestedId: path,
          degraded: false,
          editions: [],
          subjects: [],
          description: null,
          originalTitle: null,
          thumbnailUrl: null,
          pages: null,
          publisher: null,
          series: null,
          translators: [],
          rating: null,
        }
      const items = ['沙丘 Frank Herbert', 'Dune Frank Herbert'].includes(params.get('q') ?? '')
        ? [work('OL1W', 'Dune Messiah', 'Frank Herbert'), work('OL893415W', 'Dune', 'Frank Herbert', '沙丘')]
        : []
      return { items, pagination: { page: 1, pageSize: 10, total: items.length, totalPages: 1 } }
    })
    const book = (id: string, path: string, guess: [string, string | null]) =>
      scanFile({
        id,
        path,
        objectKey: path,
        collectionType: 'books',
        guess: { title: guess[0], creator: guess[1], year: null, seasonNumber: null, episodeNumber: null },
      })
    const { deps } = fakeDeps([
      book('isbn', 'Books/Dune 9780441013593.epub', ['Dune', null]),
      book('named', 'Books/Dune - Frank Herbert.epub', ['Dune', 'Frank Herbert']),
      book('localized', 'Books/沙丘 - Frank Herbert.epub', ['沙丘', 'Frank Herbert']),
    ])
    Object.assign(deps, { composedBooks: { read } })

    const byIsbn = await scanFileCandidates(deps, 'isbn')
    expect(byIsbn).toEqual([expect.objectContaining({ kind: 'book', reason: 'isbn', best: true })])
    expect(read.mock.calls[0]?.slice(0, 2)).toEqual(['work', 'works/isbn%3A9780441013593'])

    const byName = await scanFileCandidates(deps, 'named')
    expect(byName.map((candidate) => [candidate.kind === 'book' && candidate.book.title, candidate.best])).toEqual([
      ['沙丘', true],
      ['Dune Messiah', false],
    ])
    expect(await scanFileCandidates(deps, 'localized')).toEqual([
      expect.objectContaining({ kind: 'book', book: expect.objectContaining({ title: '沙丘' }), best: true }),
      expect.objectContaining({ kind: 'book', best: false }),
    ])
  })

  it('reopens both readings of a dashed year without recommending a title alone [spec: library/scan-music-and-books]', async () => {
    const { deps } = fakeDeps([
      scanFile({ id: 'orwell', path: 'Books/George Orwell - 1984.epub', collectionType: 'books' }),
      scanFile({ id: 'dune', path: 'Books/Dune - 1965.epub', collectionType: 'books' }),
      scanFile({ id: 'dated', path: 'Books/1984 - George Orwell (1949).epub', collectionType: 'books' }),
    ])
    const biography = bookWork({ airmetaId: 'ol-OL1W', work: 'OL1W', title: 'George Orwell', firstPublishYear: null })
    const other = bookWork({ airmetaId: 'ol-OL2W', work: 'OL2W', title: '1984' })
    const orwell = [{ airmetaId: null, id: null, name: 'George Orwell' }]
    const wrongTitle = bookWork({ airmetaId: 'ol-OL3W', work: 'OL3W', title: 'Animal Farm', authors: orwell })
    const novel = bookWork({
      airmetaId: 'ol-OL4W',
      work: 'OL4W',
      title: '1984',
      authors: orwell,
      firstPublishYear: 1949,
    })
    const dune = bookWork({ airmetaId: 'ol-OL5W', work: 'OL5W' })
    const pages = new Map([
      ['George Orwell', [biography]],
      ['1984 George Orwell', [biography, other, wrongTitle]],
      ['1965 Dune', [other]],
      ['Dune', [dune]],
    ])
    const read = vi.fn(async (_kind: string, _path: string, params: URLSearchParams) => {
      const items = pages.get(params.get('q')!) ?? []
      return { items, pagination: { page: 1, pageSize: 10, total: items.length, totalPages: 1 } }
    })
    Object.assign(deps, {
      scannedFiles,
      storagesRepo: { getEnabled: async () => ({ prefix: null, options: {} }) },
      composedBooks: { read },
    })
    expect(await scanFileCandidates(deps, 'orwell')).toMatchObject([
      { book: { title: 'George Orwell' }, best: false, reason: 'search' },
      { book: { title: '1984' }, best: false },
      { book: { title: 'Animal Farm' }, best: false },
    ])
    expect(await scanFileCandidates(deps, 'dune')).toMatchObject([
      { book: { title: 'Dune' }, best: true, reason: 'title_and_year' },
      { best: false },
    ])
    pages.set('1984 George Orwell', [novel])
    expect(await scanFileCandidates(deps, 'orwell')).toMatchObject([
      { book: { title: '1984' }, best: true, reason: 'title_and_creator' },
      { book: { title: 'George Orwell' }, best: false },
    ])
    read.mockClear()
    expect(await scanFileCandidates(deps, 'dated')).toMatchObject([
      { book: { title: '1984' }, best: true, reason: 'title_and_creator' },
    ])
    expect(read.mock.calls.map(([, , query]) => query.get('q'))).toEqual(['1984 George Orwell'])
  })

  it.each([
    'Books/George Orwell by Jane Austen.epub',
    'Audiobooks/Jane Austen/George Orwell/01.mp3',
  ])('keeps the author fixed in %s when reopening candidates [spec: library/scan-music-and-books]', async (path) => {
    const { deps } = fakeDeps([scanFile({ path, collectionType: 'books' })])
    const reversed = bookWork({ title: 'Jane Austen', authors: [{ airmetaId: null, id: null, name: 'George Orwell' }] })
    Object.assign(deps, {
      scannedFiles,
      storagesRepo: { getEnabled: async () => ({ prefix: null, options: {} }) },
      composedBooks: {
        read: async () => ({ items: [reversed], pagination: { page: 1, pageSize: 10, total: 1, totalPages: 1 } }),
      },
    })
    expect(await scanFileCandidates(deps, 'file-1')).toMatchObject([{ best: false, reason: 'search' }])
  })

  it('respects an explicit author when reopening book candidates [spec: library/scan-music-and-books]', async () => {
    const files = ['Frank Herbert - Dune.epub', 'Frank Herbert by Dune.epub'].map((name, i) =>
      scanFile({ id: String(i), path: `Books/${name}`, collectionType: 'books' }),
    )
    const { deps } = fakeDeps(files)
    Object.assign(deps, {
      scannedFiles,
      storagesRepo: { getEnabled: async () => ({ prefix: null, options: {} }) },
      composedBooks: {
        read: async () => ({ items: [bookWork()], pagination: { page: 1, pageSize: 10, total: 1, totalPages: 1 } }),
      },
    })
    expect(await scanFileCandidates(deps, '0')).toMatchObject([{ best: true, reason: 'title_and_creator' }])
    expect(await scanFileCandidates(deps, '1')).toMatchObject([{ best: false, reason: 'search' }])
  })

  it.each([
    ['Audiobooks', ['Dune.m4b', 'Foundation.m4b'], ['matched', 'unidentified']],
    ['Local/Spoken', ['Dune.m4b', 'Foundation.m4b'], ['matched', 'unidentified']],
    ['Local/Spoken/Frank Herbert', ['Dune.m4b', 'Dune Messiah.m4b'], ['matched', 'unidentified']],
    [
      'Local/Spoken/Frank Herbert/Dune',
      ['01.mp3', '02.mp3', '03 - Dune Messiah.mp3'],
      ['matched', 'matched', 'unidentified'],
    ],
    ['Local/Spoken/Dune', ['01.mp3', '02.mp3', 'Dune.epub'], ['matched', 'matched', 'unidentified']],
    [
      'Audiobooks/Dune',
      ['01 [9780441013593].mp3', '02 [9780441013593].mp3', '03 [9780140328721].mp3'],
      ['matched', 'matched', 'unidentified'],
    ],
  ] as const)('matches only parts of the same audiobook in %s [spec: library/match-folder]', async (folder, names, statuses) => {
    const { deps, rows, catalog } = fakeDeps(
      names.map((name, i) => {
        const path = `Media/${folder}/${name}`
        return scanFile({ id: String(i), name, path, objectKey: path, collectionType: 'books' })
      }),
    )
    Object.assign(deps, {
      storagesRepo: {
        getEnabled: async () => ({ prefix: '/Media/', options: { directories: { audiobook: 'Local/Spoken' } } }),
      },
    })
    catalog.knows.mockResolvedValue(true)
    await matchScanFile(deps, '0', { kind: 'book', mediaKey: 'airmeta:book:ol-OL893415W' })
    expect([...rows.values()].map(({ status }) => status)).toEqual(statuses)
    expect(catalog.file.mock.calls.map(([, object]) => object.name)).toEqual(
      names.filter((_, i) => statuses[i] === 'matched'),
    )
  })

  it('files a book file as the book it was matched to [spec: library/match-folder]', async () => {
    const { deps, catalog } = fakeDeps([
      scanFile({ collectionType: 'books', path: 'Books/Dune.epub', objectKey: 'Books/Dune.epub', name: 'Dune.epub' }),
    ])
    Object.assign(deps, {
      composedBooks: {
        read: async () => ({
          airmetaId: 'ol-OL893415W',
          work: 'OL893415W',
          title: 'Dune',
          localizedTitle: null,
          authors: [{ airmetaId: null, id: null, name: 'Frank Herbert' }],
          languages: [],
          firstPublishYear: 1965,
          coverUrl: null,
          isbns13: [],
          requestedId: 'OL893415W',
          degraded: false,
          editions: [],
          subjects: [],
          description: null,
          originalTitle: null,
          thumbnailUrl: null,
          pages: null,
          publisher: null,
          series: null,
          translators: [],
          rating: null,
        }),
      },
    })
    await matchScanFile(deps, 'file-1', { kind: 'book', mediaKey: 'airmeta:book:ol-OL893415W' })
    const [placement] = catalog.file.mock.calls[0] ?? []
    expect(placement?.collection).toBe('books')
    expect(placement?.items[0]?.card?.title).toBe('Dune')
    await expect(
      matchScanFile(deps, 'file-1', { kind: 'book', mediaKey: 'airmeta:book:ol-OL893415W' }),
    ).rejects.toBeInstanceOf(ResourceConflictError)
  })
  it('never recommends a film for an episode numbered from the start of the series, and recommends the series when it names one', async () => {
    const numbered = (title: string, episodeNumber: number, id: string) =>
      scanFile({
        id,
        path: `TV/${title} - ${episodeNumber}.mkv`,
        collectionType: 'tvshows',
        guess: { title, creator: null, year: null, seasonNumber: null, episodeNumber },
      })
    const rocky = fakeDeps([numbered('Rocky', 4, 'rocky')], [result(1366, 'Rocky', '1976')])
    expect(await scanFileCandidates(rocky.deps, 'rocky')).toMatchObject([
      { kind: 'video', media: { id: 1366 }, best: false },
    ])

    const onePiece = fakeDeps(
      [numbered('One Piece', 1101, 'one-piece')],
      [result(111110, 'One Piece', '2023'), { ...result(37854, 'One Piece', '1999'), kind: 'tv' as const }],
    )
    const candidates = await scanFileCandidates(onePiece.deps, 'one-piece')
    expect(candidates.find((candidate) => candidate.kind === 'video' && candidate.media.kind === 'tv')).toMatchObject({
      best: true,
    })
    expect(
      candidates.find((candidate) => candidate.kind === 'video' && candidate.media.kind === 'movie'),
    ).toMatchObject({ best: false })
  })

  it('batch-matches same-folder TV episodes when matchFolder is true and reuses cached season metadata', async () => {
    const folder = 'Shared/CartoonShow/CartoonShow.PinYin.S01.2022.2160p.HQ.WEB-DL.AAC.H265'
    const episodeFile = (
      id: string,
      name: string,
      overrides: Partial<StorageScanFileRecord> = {},
    ): StorageScanFileRecord =>
      scanFile({
        id,
        path: `${folder}/${name}`,
        objectKey: `${folder}/${name}`,
        name,
        collectionType: 'tvshows',
        guess: { title: 'CartoonShow', creator: null, year: 2022, seasonNumber: 1, episodeNumber: null },
        ...overrides,
      })

    const { deps, rows, catalog, provider } = fakeDeps([
      episodeFile('ep-1', 'CartoonShow.PinYin.S01E01.2022.2160p.HQ.WEB-DL.AAC.H265.mp4', {
        guess: { title: 'CartoonShow', creator: null, year: 2022, seasonNumber: 1, episodeNumber: 1 },
      }),
      episodeFile('ep-9', 'CartoonShow.PinYin.S01E09.2022.2160p.HQ.WEB-DL.AAC.H265.mp4', {
        guess: { title: 'CartoonShow', creator: null, year: 2022, seasonNumber: 1, episodeNumber: 9 },
      }),
      episodeFile('ep-10-zh', 'CartoonShow 第10集 2022 2160p.mp4', {
        collectionType: 'movies',
        guess: { title: 'CartoonShow', creator: null, year: 2022, seasonNumber: null, episodeNumber: null },
      }),
      episodeFile('ep-11-explicit', 'CartoonShow.EP11.2160p.H265.mp4', {
        collectionType: 'movies',
        guess: { title: 'CartoonShow', creator: null, year: null, seasonNumber: null, episodeNumber: null },
      }),
      episodeFile('ep-dup', 'CartoonShow.PinYin.S01E09.Alt.2022.2160p.mp4', {
        guess: { title: 'CartoonShow', creator: null, year: 2022, seasonNumber: 1, episodeNumber: 9 },
      }),
      episodeFile('ep-no-num', 'CartoonShow.2022.2160p.H265.Trailer.mp4', {
        collectionType: 'movies',
        guess: { title: 'CartoonShow', creator: null, year: 2022, seasonNumber: null, episodeNumber: null },
      }),
      scanFile({
        id: 'other-folder',
        path: 'Shared/OtherShow/OtherShow.S01E02.mp4',
        objectKey: 'Shared/OtherShow/OtherShow.S01E02.mp4',
        name: 'OtherShow.S01E02.mp4',
        collectionType: 'tvshows',
        guess: { title: 'OtherShow', creator: null, year: null, seasonNumber: 1, episodeNumber: 2 },
      }),
    ])

    const matched = await matchScanFile(
      deps,
      'ep-1',
      { kind: 'tv', tmdbId: 200100, seasonNumber: 1, episodeNumber: 1 },
      100,
      { matchFolder: true },
    )

    expect(matched).toMatchObject({
      status: 'matched',
      match: { kind: 'tv', tmdbId: 200100, seasonNumber: 1, episodeNumber: 1 },
      matchedCount: 4,
    })
    expect(rows.get('ep-1')?.status).toBe('matched')
    expect(rows.get('ep-9')?.match).toEqual({ kind: 'tv', tmdbId: 200100, seasonNumber: 1, episodeNumber: 9 })
    expect(rows.get('ep-10-zh')?.match).toEqual({ kind: 'tv', tmdbId: 200100, seasonNumber: 1, episodeNumber: 10 })
    expect(rows.get('ep-11-explicit')?.match).toEqual({
      kind: 'tv',
      tmdbId: 200100,
      seasonNumber: 1,
      episodeNumber: 11,
    })
    expect(rows.get('ep-dup')?.status).toBe('unidentified')
    expect(rows.get('ep-no-num')?.status).toBe('unidentified')
    expect(rows.get('other-folder')?.status).toBe('unidentified')
    expect(catalog.file).toHaveBeenCalledTimes(4)
    expect(provider.season).toHaveBeenCalledTimes(1)
  })

  it('propagates corrected season while preserving distinct explicit seasons, and keeps single-file match default', async () => {
    const folder = 'TV/MultiSeason'
    const make = (id: string, name: string, seasonNumber: number | null, episodeNumber: number | null) =>
      scanFile({
        id,
        path: `${folder}/${name}`,
        objectKey: `${folder}/${name}`,
        name,
        collectionType: 'tvshows',
        guess: { title: 'MultiSeason', creator: null, year: null, seasonNumber, episodeNumber },
      })

    const single = fakeDeps([make('a', 'Show.S01E01.mkv', 1, 1), make('b', 'Show.S01E02.mkv', 1, 2)])
    const singleResult = await matchScanFile(single.deps, 'a', {
      kind: 'tv',
      tmdbId: 500,
      seasonNumber: 2,
      episodeNumber: 1,
    })
    expect(singleResult.matchedCount).toBeUndefined()
    expect(single.rows.get('b')?.status).toBe('unidentified')

    const batch = fakeDeps([
      make('a', 'Show.S01E01.mkv', 1, 1),
      make('b', 'Show.S01E02.mkv', 1, 2),
      make('c', 'Show.S02E01.mkv', 2, 1),
    ])
    const batchResult = await matchScanFile(
      batch.deps,
      'a',
      { kind: 'tv', tmdbId: 500, seasonNumber: 3, episodeNumber: 1 },
      200,
      { matchFolder: true },
    )
    expect(batchResult.matchedCount).toBe(3)
    expect(batch.rows.get('a')?.match).toEqual({ kind: 'tv', tmdbId: 500, seasonNumber: 3, episodeNumber: 1 })
    expect(batch.rows.get('b')?.match).toEqual({ kind: 'tv', tmdbId: 500, seasonNumber: 3, episodeNumber: 2 })
    expect(batch.rows.get('c')?.match).toEqual({ kind: 'tv', tmdbId: 500, seasonNumber: 2, episodeNumber: 1 })
  })

  it('ignores misleading year/resolution tokens, handles version suffixes, tolerates sibling resolve errors, and skips storage roots', async () => {
    const folder = 'TV/EdgeCases'
    const make = (id: string, name: string, overrides: Partial<StorageScanFileRecord> = {}) =>
      scanFile({
        id,
        path: `${folder}/${name}`,
        objectKey: `${folder}/${name}`,
        name,
        collectionType: 'movies',
        guess: { title: 'EdgeCases', creator: null, year: null, seasonNumber: null, episodeNumber: null },
        ...overrides,
      })

    const { deps, rows, repo } = fakeDeps([
      make('ep-1', 'Show.S01E01.mkv', {
        collectionType: 'tvshows',
        guess: { title: 'Show', creator: null, year: null, seasonNumber: 1, episodeNumber: 1 },
      }),
      make('ep-2-v2', 'Show.EP02v2.1080p.mkv'),
      make('ep-3-v2', 'Show - 03v2 [1080p].mkv'),
      make('ep-4-err', 'Show.E04.mkv'),
      make('wall-e', 'WALL-E.2008.1080p.mkv'),
      make('formula-e', 'Formula.E.2023.Highlights.mkv'),
      make('e-res', 'Show.E-1080.mkv'),
    ])
    const originalResolve = repo.resolve
    repo.resolve = vi.fn(async (id, patch) => {
      if (id === 'ep-4-err') throw new Error('transient D1 error')
      return originalResolve(id, patch)
    })

    const matched = await matchScanFile(
      deps,
      'ep-1',
      { kind: 'tv', tmdbId: 777, seasonNumber: 1, episodeNumber: 1 },
      300,
      { matchFolder: true },
    )
    expect(matched.matchedCount).toBe(3)
    expect(rows.get('ep-2-v2')?.match).toEqual({ kind: 'tv', tmdbId: 777, seasonNumber: 1, episodeNumber: 2 })
    expect(rows.get('ep-3-v2')?.match).toEqual({ kind: 'tv', tmdbId: 777, seasonNumber: 1, episodeNumber: 3 })
    expect(rows.get('ep-4-err')?.status).toBe('unidentified')
    expect(rows.get('wall-e')?.status).toBe('unidentified')
    expect(rows.get('formula-e')?.status).toBe('unidentified')
    expect(rows.get('e-res')?.status).toBe('unidentified')

    const driveRoot = fakeDeps([
      scanFile({
        id: 'root-1',
        path: 'folder-id:root/Show.S01E01.mkv',
        objectKey: 'folder-id:root/Show.S01E01.mkv',
        name: 'Show.S01E01.mkv',
        collectionType: 'tvshows',
        guess: { title: 'Show', creator: null, year: null, seasonNumber: 1, episodeNumber: 1 },
      }),
      scanFile({
        id: 'root-2',
        path: 'folder-id:root/Show.S01E02.mkv',
        objectKey: 'folder-id:root/Show.S01E02.mkv',
        name: 'Show.S01E02.mkv',
        collectionType: 'tvshows',
        guess: { title: 'Show', creator: null, year: null, seasonNumber: 1, episodeNumber: 2 },
      }),
    ])
    const rootResult = await matchScanFile(
      driveRoot.deps,
      'root-1',
      { kind: 'tv', tmdbId: 777, seasonNumber: 1, episodeNumber: 1 },
      301,
      { matchFolder: true },
    )
    expect(rootResult.matchedCount).toBeUndefined()
    expect(driveRoot.rows.get('root-2')?.status).toBe('unidentified')
  })
})
