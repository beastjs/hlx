import { createUpload } from '@mux/upchunk'

export type UploadCallbacks = {
  onProgress: (value: number) => void
  onStatus: (value: string) => void
}

export async function uploadFile(file: File, uploadUrl: string, { onProgress, onStatus }: UploadCallbacks, uploadToken?: string) {
  onStatus('Uploading…')
  await new Promise<void>((resolve, reject) => {
    const upload = createUpload({ endpoint: uploadUrl, file, chunkSize: 8192, retryCodes: [0, 408, 502, 503, 504],
      headers: uploadToken ? { Authorization: `Bearer ${uploadToken}` } : undefined })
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
}
