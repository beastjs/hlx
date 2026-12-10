import { ConvexHttpClient } from 'convex/browser'
import type { User } from 'firebase/auth'
import { api } from '../../convex/_generated/api'
import { maxUploadBytes } from '../spike-contract'
import { uploadFile, type UploadCallbacks } from './upload-file'

export const mediaApiOrigin = import.meta.env.PUBLIC_HLX_MEDIA_ORIGIN?.trim() as string | undefined
const convexUrl = import.meta.env.PUBLIC_CONVEX_URL?.trim() as string | undefined
export const dashboardConfigured = Boolean(mediaApiOrigin && convexUrl)

export type Asset = {
  id: string
  state: 'awaiting_upload' | 'queued' | 'processing' | 'ready' | 'failed'
  createdAt: string
  playbackId: string | null
  embedUrl: string | null
  failureReason: string | null
}
export type Playback = { manifestUrl: string; posterUrl: string }
export type Project = Awaited<ReturnType<typeof loadWorkspace>>['projects'][number]

export async function loadWorkspace(user: User) {
  if (!convexUrl) throw new Error('Convex is not configured.')
  const client = new ConvexHttpClient(convexUrl, { auth: await user.getIdToken() })
  const [profile, first] = await Promise.all([client.query(api.users.viewer, {}), client.query(api.projects.list, {})])
  const projects = [...first.projects]
  let cursor = first.nextCursor
  while (cursor) {
    const page = await client.query(api.projects.list, { cursor })
    projects.push(...page.projects)
    cursor = page.nextCursor
  }
  return { profile, projects }
}

async function checked<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const result = await response.json().catch(() => null)
    throw new Error(result?.error ?? `Request failed (${response.status}).`)
  }
  return response.status === 204 ? undefined as T : response.json()
}

function mediaUrl(path: string) {
  if (!mediaApiOrigin) throw new Error('The media API is not configured.')
  return new URL(path, mediaApiOrigin)
}

export async function publicPlayback(playbackId: string, signal?: AbortSignal) {
  return checked<Playback>(await fetch(mediaUrl(`/v1/playbacks/${encodeURIComponent(playbackId)}`), { signal }))
}

export function projectClient(user: User, projectId: string) {
  async function request<T>(path: string, options: RequestInit = {}, after?: string) {
    const url = mediaUrl(path)
    url.searchParams.set('projectId', projectId)
    if (after) url.searchParams.set('after', after)
    const headers = new Headers(options.headers)
    async function send(forceRefresh = false) {
      headers.set('Authorization', `Bearer ${await user.getIdToken(forceRefresh)}`)
      return fetch(url, { ...options, headers })
    }
    let response = await send()
    if (response.status === 401 && !options.signal?.aborted) response = await send(true)
    return checked<T>(response)
  }

  return {
    list: (after?: string) => request<{ data: Asset[]; nextCursor: string | null }>('/v1/assets', {}, after),
    async upload(input: File, callbacks: UploadCallbacks) {
      if (input.size < 1 || input.size > maxUploadBytes) throw new Error('Choose a non-empty MP4 up to 2 GB.')
      const upload = await request<{ assetId: string; uploadUrl: string; uploadToken?: string }>('/v1/uploads', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sizeBytes: input.size }),
      })
      await uploadFile(input, upload.uploadUrl, callbacks, upload.uploadToken)
      return upload.assetId
    },
    preview: (id: string) => request<Playback>(`/v1/assets/${id}/playback`, { method: 'POST' }),
    publish: (id: string) => request<Asset>(`/v1/assets/${id}/publish`, { method: 'POST' }),
    remove: (id: string) => request<void>(`/v1/assets/${id}`, { method: 'DELETE' }),
    reportError: (id: string) => request<void>(`/v1/assets/${id}/playback-errors`, { method: 'POST' }),
    createKey: () => request<{ id: string; token: string }>('/v1/api-keys', { method: 'POST' }),
    revokeKey: (id: string) => request<void>(`/v1/api-keys/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  }
}
