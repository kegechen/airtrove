import type { ArchivedFile } from '@server/kernel/domain/media-file'
import type { Identity } from '@server/modules/identity'
import type { AnimeAiring, AnimeSeries, Metadata, SourceTarget } from '@server/modules/metadata'
import type { Events, Platform } from '@server/modules/platform'
import type {
  BookFormat,
  StorageScanCollectionType,
  StorageScanFileCandidate,
  StorageScanFileMatch,
} from '@shared/types/library'
import type { BookDetails, MediaSeasonDetails, MusicAlbumDetails, MusicRecordingDetails } from '@shared/types/metadata'
import type { StorageDirectories, StorageScanFileMedia } from '@shared/types/storage'
import type { CatalogKey } from '../../domain/item-keys'
import type {
  CatalogCard,
  DueItem,
  FilePlacement,
  LibraryCatalog,
  MusicLibraryRepo,
  ScannedFiles,
  SongsRepo,
} from '../../ports'

export type LibraryKindDeps = Pick<Platform, 'siteSettings'> &
  Pick<Identity, 'userSettings'> &
  Metadata & {
    libraryCatalog: LibraryCatalog
    scannedFiles: ScannedFiles
    musicLibraryRepo: MusicLibraryRepo
    songsRepo: SongsRepo
    events: Events
  }

export interface LibraryKindReads {
  book(deps: LibraryKindDeps, mediaKey: string): Promise<BookDetails>
  musicAlbum(deps: LibraryKindDeps, mediaKey: string): Promise<MusicAlbumDetails & { degraded: boolean }>
  musicRecording(deps: LibraryKindDeps, mediaKey: string): Promise<MusicRecordingDetails>
}

export type ScanMemo = Map<string, Promise<StorageScanFileCandidate[]>> & {
  recordingRetryAt?: number
  albums?: Map<string, ReturnType<LibraryKindReads['musicAlbum']>>
  artists?: Map<string, string | null>
  anime?: Map<number, Promise<Map<number, AnimeAiring> | null>>
  animeSeries?: Map<number, Promise<AnimeSeries | null>>
  romajiTitles?: Map<number, Promise<string[]>>
  seasons?: Map<string, Promise<MediaSeasonDetails | null>>
  tmdbSource?: Promise<SourceTarget>
  knownCatalogKeys?: Set<string>
}

export type FileSource =
  | { from: 'download'; file: ArchivedFile }
  | {
      from: 'scan'
      collectionType: StorageScanCollectionType
      path: string
      root: string
      directories?: StorageDirectories | null
      media: StorageScanFileMedia | null
      audioEvidence?: () => ReturnType<typeof import('@server/modules/storage').readAudioEvidence>
      memo?: ScanMemo
    }
  | { from: 'match'; match: StorageScanFileMatch; path: string; sibling?: boolean; memo?: ScanMemo }

export interface ItemOfOptions {
  format?: BookFormat
  card?: CatalogCard
  read?: { song?: MusicRecordingDetails }
}

export interface LibraryKind {
  readonly id: 'video' | 'music' | 'book'
  owns(download: { mediaKey: string; category?: string | null }): boolean
  locate(deps: LibraryKindDeps, source: FileSource): Promise<FilePlacement | null>
  itemKey(mediaKey: string, format?: BookFormat): CatalogKey | null
  itemOf(deps: LibraryKindDeps, mediaKey: string, options?: ItemOfOptions): Promise<string>
  refresh(deps: LibraryKindDeps, item: DueItem): Promise<void>
}
