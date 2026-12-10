export const spikeApi = '/api/spike'
export const maxUploadBytes = 2_000_000_000
export const maxDurationSeconds = 1_800

export type ReadyAsset = {
  id: string
  state: 'ready'
  manifestUrl: string
  posterUrl: string
}

export type SpikeAsset =
  | { id: string; state: 'awaiting_upload' | 'processing' }
  | { id: string; state: 'failed'; error: string }
  | ReadyAsset

export type SpikeUpload = { assetId: string; uploadUrl: string }
