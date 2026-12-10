import { createUpload } from '@mux/upchunk'
import { maxUploadBytes, spikeApi, type ReadyAsset, type SpikeAsset, type SpikeUpload } from './spike-contract'

type UploadCallbacks = {
  onProgress: (value: number) => void
  onStatus: (value: string) => void
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const response = await fetch(`${spikeApi}${path}`, options)
  if (!response.ok) {
    const result = await response.json().catch(() => null)
    throw new Error(result?.error ?? `Request failed (${response.status}).`)
  }
  return response.json()
}

export async function uploadVideo(file: File, { onProgress, onStatus }: UploadCallbacks): Promise<ReadyAsset> {
  if (file.size < 1 || file.size > maxUploadBytes) {
    throw new Error('Choose a non-empty MP4 up to 2 GB.')
  }

  const { assetId, uploadUrl } = await request<SpikeUpload>('/uploads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ size: file.size }),
  })

  onStatus('Uploading…')
  await new Promise<void>((resolve, reject) => {
    const upload = createUpload({
      endpoint: uploadUrl,
      file,
      chunkSize: 8192,
      // XMLHttpRequest reports connection failures as status 0.
      retryCodes: [0, 408, 502, 503, 504],
    })
    upload.on('progress', ({ detail }) => {
      onStatus('Uploading…')
      onProgress(detail)
    })
    upload.on('attemptFailure', () => onStatus('Upload interrupted. Retrying…'))
    upload.on('offline', () => onStatus('Upload paused. Waiting for a connection…'))
    upload.once('success', () => resolve())
    upload.once('error', () => reject(new Error('The upload stopped. Try selecting the file again.')))
  })

  onProgress(100)
  onStatus('Processing video…')
  const path = `/assets/${assetId}`
  let asset = await request<SpikeAsset>(`${path}/complete`, { method: 'POST' })
  while (asset.state === 'processing') {
    await new Promise<void>(resolve => setTimeout(resolve, 750))
    asset = await request<SpikeAsset>(path)
  }
  if (asset.state === 'failed') throw new Error(asset.error)
  if (asset.state !== 'ready') throw new Error('The upload has not finished.')
  return asset
}
