import { describe, expect, it } from 'vitest'
import { type BatchEpisodeFile, planTvFolderMatches } from './batch-episode-match'

function videoFile(id: string, path: string, overrides: Partial<BatchEpisodeFile> = {}): BatchEpisodeFile {
  const name = path.split('/').at(-1) ?? path
  return {
    id,
    storageId: 'storage-1',
    path,
    name,
    collectionType: 'tvshows',
    guess: { title: 'CartoonShow', creator: null, year: 2022, seasonNumber: null, episodeNumber: null },
    ...overrides,
  }
}

describe('planTvFolderMatches', () => {
  it('plans same-folder TV matches in deterministic order while skipping duplicates, trailers, and other folders', () => {
    const folder = '/Shared/CartoonShow/Season1'
    const anchor = videoFile('ep-1', `${folder}/CartoonShow.S01E01.2022.2160p.mp4`, {
      guess: { title: 'CartoonShow', creator: null, year: 2022, seasonNumber: 1, episodeNumber: 1 },
    })
    const candidates = [
      anchor,
      videoFile('ep-3', `${folder}/CartoonShow.EP03v2.2160p.mp4`, { collectionType: 'movies' }),
      videoFile('ep-2', `${folder}/CartoonShow.S01E02.2022.2160p.mp4`, {
        guess: { title: 'CartoonShow', creator: null, year: 2022, seasonNumber: 1, episodeNumber: 2 },
      }),
      videoFile('ep-2-dup', `${folder}/CartoonShow.S01E02.Alt.mp4`, {
        guess: { title: 'CartoonShow', creator: null, year: 2022, seasonNumber: 1, episodeNumber: 2 },
      }),
      videoFile('wall-e', `${folder}/WALL-E.2008.1080p.mkv`, { collectionType: 'movies' }),
      videoFile('other-folder', '/Shared/OtherShow/OtherShow.S01E04.mp4', {
        guess: { title: 'OtherShow', creator: null, year: null, seasonNumber: 1, episodeNumber: 4 },
      }),
      videoFile('other-storage', `${folder}/CartoonShow.S01E05.mp4`, {
        storageId: 'storage-2',
        guess: { title: 'CartoonShow', creator: null, year: null, seasonNumber: 1, episodeNumber: 5 },
      }),
    ]

    const plan = planTvFolderMatches(anchor, candidates, {
      kind: 'tv',
      tmdbId: 200100,
      seasonNumber: 1,
      episodeNumber: 1,
    })

    expect(plan.map(({ file, match }) => ({ id: file.id, match }))).toEqual([
      { id: 'ep-1', match: { kind: 'tv', tmdbId: 200100, seasonNumber: 1, episodeNumber: 1 } },
      { id: 'ep-3', match: { kind: 'tv', tmdbId: 200100, seasonNumber: 1, episodeNumber: 3 } },
      { id: 'ep-2', match: { kind: 'tv', tmdbId: 200100, seasonNumber: 1, episodeNumber: 2 } },
    ])
  })

  it('returns only the anchor when the file sits at the storage root', () => {
    const anchor = videoFile('ep-1', '/Show.S01E01.mp4', {
      guess: { title: 'Show', creator: null, year: null, seasonNumber: 1, episodeNumber: 1 },
    })
    const sibling = videoFile('ep-2', '/Show.S01E02.mp4', {
      guess: { title: 'Show', creator: null, year: null, seasonNumber: 1, episodeNumber: 2 },
    })
    const plan = planTvFolderMatches(anchor, [anchor, sibling], {
      kind: 'tv',
      tmdbId: 99,
      seasonNumber: 1,
      episodeNumber: 1,
    })
    expect(plan.map((item) => item.file.id)).toEqual(['ep-1'])
  })
})
