export type AssetState = 'awaiting_upload' | 'queued' | 'processing' | 'ready' | 'failed'

export type Asset = {
  id: string
  state: AssetState
  createdAt: Date
  playbackId: string | null
  failureReason: string | null
  embedUrl: string | null
}

type MediaOutput = { prefix: string; projectId: string }
export type Publication<Kind extends 'published' | 'unpublished', Row = Asset> =
  { kind: Kind; asset: Row } | { kind: 'missing' } | { kind: 'notReady' }

export const keyPrefix = 'hlx_'

export interface MediaStore {
  privateOutput(assetId: string, projectId?: string): Promise<MediaOutput | null>
  publicOutput(playbackId: string): Promise<MediaOutput | null>
  recordPlayback(projectId: string, bytes: number, errors: number, cacheBytes?: number): Promise<void>
  resolveKey(token: string): Promise<string | null>
  issueKey(projectId: string): Promise<{ id: string; token: string }>
  revokeKey(projectId: string, keyId: string): Promise<boolean>
  listAssets(projectId: string, after: string | null): Promise<{ data: Asset[]; nextCursor: string | null } | null>
  getAsset(projectId: string, assetId: string): Promise<Asset | null>
  publishAsset(projectId: string, assetId: string): Promise<Publication<'published'>>
  unpublishAsset(projectId: string, assetId: string): Promise<Publication<'unpublished'>>
  deleteAsset(projectId: string, assetId: string): Promise<boolean>
}
