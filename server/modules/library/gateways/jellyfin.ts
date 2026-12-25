import { ResourceNotFoundError } from '@server/kernel/errors'
import {
  type Identity,
  type MediaServerUser,
  resolveAppPasswordSession,
  signInWithAppPassword,
  signOutAppPasswordSession,
} from '@server/modules/identity'
import type {
  AuthAdapter,
  JellyfinClientInfo,
  JellyfinDeps,
  JellyfinUser,
  LyricsProvider,
  MusicGenres,
  PlayTarget,
  StorageProvider,
  StorageRegistry,
} from '@tftt/airfin-core'
import { createGenreGroups, musicGenreArtwork } from '../domain/music-genres'
import { FETCHED_SUBTITLE_STORAGE_ID } from '../domain/subtitle-search'
import type { LanPlaybackResolver } from '../ports'
import type { LibraryDeps } from '../usecases/deps'
import { storedFilePlayback } from '../usecases/library-files'
import { readTrackLyrics } from '../usecases/lyrics'
import { readStoredRange } from './stored-file-range'

export type JellyfinGatewayDeps = LibraryDeps & Pick<Identity, 'appPasswordsRepo'>

export async function createJellyfinMusicGenres(
  deps: Pick<LibraryDeps, 'musicGenreGraph'>,
  origin: string,
): Promise<MusicGenres> {
  return {
    group: createGenreGroups(await deps.musicGenreGraph()).group,
    cover(name) {
      const artwork = musicGenreArtwork(name)
      return artwork ? `${origin}/music-genres/${artwork}-v1.png` : undefined
    },
  }
}

export function createJellyfinAuth(deps: JellyfinGatewayDeps): AuthAdapter {
  return {
    async authenticateByName({ username, password, client }) {
      const result = await signInWithAppPassword(deps, { username, password, client: clientDetails(client) })
      return result ? { user: toJellyfinUser(result.user), accessToken: result.accessToken } : null
    },
    async authenticateToken(token) {
      const user = await resolveAppPasswordSession(deps, token)
      return user ? toJellyfinUser(user) : null
    },
    async getUser(userId) {
      const user = await deps.appPasswordsRepo.getUser(userId)
      return user ? toJellyfinUser(user) : null
    },
    async listUsers() {
      return (await deps.appPasswordsRepo.listUsers()).map(toJellyfinUser)
    },
    async logout(token) {
      await signOutAppPasswordSession(deps, token)
    },
  }
}

export function createJellyfinPlayTargetFetch(
  deps: Pick<LibraryDeps, 'storedFileProxy'>,
): NonNullable<JellyfinDeps['fetchPlayTarget']> {
  return async (url, { method, headers, signal }) => {
    let range: string | null = null
    const conditions: Record<string, string> = {}
    const requestHeaders: Record<string, string> = {}
    headers.forEach((value, name) => {
      const lower = name.toLowerCase()
      if (lower === 'range') range = value
      else if (lower === 'if-range' || lower === 'if-none-match' || lower === 'if-modified-since') {
        conditions[lower] = value
      } else requestHeaders[name] = value
    })
    return deps.storedFileProxy.fetch(
      { url, headers: requestHeaders },
      { method, range: range ?? undefined, conditions, signal },
    )
  }
}

export function createJellyfinLyrics(deps: JellyfinGatewayDeps, credentialsSecret: string): LyricsProvider {
  return {
    missing: (itemIds) => deps.trackLyricsRepo.itemsWithout(itemIds),
    async read(fileId) {
      try {
        return { text: (await readTrackLyrics(deps, credentialsSecret, fileId)).text }
      } catch (error) {
        if (error instanceof ResourceNotFoundError) return null
        throw error
      }
    },
  }
}

export function createJellyfinStorageRegistry(
  deps: JellyfinGatewayDeps,
  credentialsSecret: () => string,
  lanResolver?: LanPlaybackResolver,
): StorageRegistry {
  return {
    get(storageId) {
      if (storageId === FETCHED_SUBTITLE_STORAGE_ID) return fetchedSubtitleStorage(deps)
      const cloudPlayTarget = async (key: string): Promise<PlayTarget> => {
        const access = await storedFilePlayback(deps, credentialsSecret(), storageId, key)
        return access.kind === 'redirect'
          ? { mode: 'redirect', url: access.location }
          : { mode: 'proxy', url: access.request.url, headers: access.request.headers }
      }
      const playTarget = async (key: string): Promise<PlayTarget> => {
        if (lanResolver) {
          try {
            const file = await deps.libraryCatalog?.getFileByStorageRemote?.(storageId, key)
            const lanUrl = await lanResolver.resolve({
              storageId,
              remoteId: key,
              remotePath: file?.path ?? key,
              fileName: file?.name ?? key.split('/').pop() ?? key,
              sizeBytes: file?.sizeBytes ?? 0,
            })
            if (lanUrl) return { mode: 'redirect', url: lanUrl }
          } catch (error) {
            console.warn(
              JSON.stringify({
                event: 'jellyfin.lan_resolve.failed',
                errorClass: error instanceof Error ? error.name : 'UnknownError',
              }),
            )
          }
        }
        return cloudPlayTarget(key)
      }
      const rangeTargets = new Map<string, Promise<PlayTarget>>()
      return {
        storageId,
        getPlayTarget: playTarget,
        async readSmallFile(key) {
          const target = await cloudPlayTarget(key)
          const response = await fetch(target.url, target.mode === 'proxy' ? { headers: target.headers } : undefined)
          if (!response.ok)
            throw new Error(`Reading ${key} from storage ${storageId} failed with HTTP ${response.status}.`)
          return response.text()
        },
        async readRange(key, offset, length) {
          let target = rangeTargets.get(key)
          if (!target) {
            target = cloudPlayTarget(key)
            rangeTargets.set(key, target)
          }
          return readStoredRange(await target, offset, length)
        },
      }
    },
  }
}

function fetchedSubtitleStorage(deps: JellyfinGatewayDeps): StorageProvider {
  return {
    storageId: FETCHED_SUBTITLE_STORAGE_ID,
    async getPlayTarget(key) {
      throw new Error(`Fetched subtitle ${key} is not a playable file.`)
    },
    async readSmallFile(key) {
      const subtitle = await deps.fetchedSubtitlesRepo.get(key)
      if (!subtitle) throw new Error(`Fetched subtitle ${key} no longer exists.`)
      return subtitle.content
    },
  }
}

function toJellyfinUser(user: MediaServerUser): JellyfinUser {
  return { id: user.id, name: user.name, isAdmin: user.role === 'admin', allowedLibraryIds: null }
}

function clientDetails(client: JellyfinClientInfo) {
  return {
    client: client.client ?? null,
    device: client.device ?? null,
    deviceId: client.deviceId ?? null,
    version: client.version ?? null,
  }
}
