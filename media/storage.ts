import { GoogleAuth } from 'google-auth-library'

export function createStorage(emulator = process.env.STORAGE_EMULATOR_HOST) {
  const origin = emulator ?? 'https://storage.googleapis.com'
  const auth = emulator ? null : new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/devstorage.read_write'] })

  async function request(path: string, options: RequestInit = {}) {
    const headers = new Headers(options.headers)
    if (auth) {
      const token = await auth.getAccessToken()
      if (!token) throw new Error('Cloud Storage authentication failed.')
      headers.set('Authorization', `Bearer ${token}`)
    }
    return fetch(new URL(path, origin), { ...options, headers, redirect: 'error' })
  }

  function objectPath(bucket: string, key: string) {
    return `/storage/v1/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(key)}`
  }

  return {
    async read(bucket: string, key: string, generation?: string, signal?: AbortSignal) {
      const query = new URLSearchParams({ alt: 'media' })
      if (generation) query.set('generation', generation)
      const result = await request(`${objectPath(bucket, key)}?${query}`, { signal })
      if (result.status === 404) return null
      if (!result.ok) throw new Error(`Cloud Storage read failed (${result.status}).`)
      return result
    },

    async write(bucket: string, key: string, body: Blob, contentType: string, signal?: AbortSignal) {
      const query = new URLSearchParams({ uploadType: 'media', name: key, ifGenerationMatch: '0' })
      const result = await request(`/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?${query}`, {
        method: 'POST', headers: { 'Content-Type': contentType }, body, signal,
      })
      if (!result.ok) throw new Error(`Cloud Storage write failed (${result.status}).`)
      await result.body?.cancel()
    },

    async delete(bucket: string, key: string, generation?: string) {
      const query = generation ? `?generation=${encodeURIComponent(generation)}` : ''
      const result = await request(`${objectPath(bucket, key)}${query}`, { method: 'DELETE' })
      if (!result.ok && result.status !== 404) throw new Error(`Cloud Storage deletion failed (${result.status}).`)
    },

    async list(bucket: string, prefix: string, pageToken?: string) {
      if (!prefix.endsWith('/')) throw new Error('A directory prefix is required to list media.')
      const query = new URLSearchParams({ prefix, maxResults: '200' })
      if (pageToken) query.set('pageToken', pageToken)
      const result = await request(`/storage/v1/b/${encodeURIComponent(bucket)}/o?${query}`)
      if (!result.ok) throw new Error(`Cloud Storage list failed (${result.status}).`)
      const page = await result.json() as { items?: { name: string }[]; nextPageToken?: string }
      return { keys: (page.items ?? []).map(item => item.name), nextPageToken: page.nextPageToken }
    },

    async beginUpload(bucket: string, key: string, size: number, browserOrigin: string | null) {
      const query = new URLSearchParams({ uploadType: 'resumable', name: key, ifGenerationMatch: '0' })
      const headers = new Headers({ 'Content-Type': 'application/json', 'X-Upload-Content-Length': String(size) })
      if (browserOrigin) headers.set('Origin', browserOrigin)
      const result = await request(`/upload/storage/v1/b/${encodeURIComponent(bucket)}/o?${query}`, {
        method: 'POST', headers, body: JSON.stringify({ contentType: 'video/mp4' }),
      })
      const location = result.headers.get('Location')
      if (!result.ok || !location) throw new Error('Cloud Storage could not start the upload.')
      return location
    },

    async metadata(bucket: string, key: string, generation: string) {
      const result = await request(`${objectPath(bucket, key)}?generation=${encodeURIComponent(generation)}`)
      if (result.status === 404) return null
      if (!result.ok) throw new Error(`Cloud Storage metadata lookup failed (${result.status}).`)
      const data = await result.json() as { size: string; generation: string; name: string; bucket: string }
      if (data.generation !== generation || data.name !== key || data.bucket !== bucket) return null
      return { size: Number(data.size) }
    },
  }
}

export type MediaStorage = ReturnType<typeof createStorage>
