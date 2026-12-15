import { ConvexClient, ConvexHttpClient } from 'convex/browser'
import type { FunctionReturnType } from 'convex/server'
import type { User } from 'firebase/auth'
import { ConvexError } from 'convex/values'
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
export type ProjectLimits = {
  uploadLimit: number
  usedUploads: number
  resetAt: number
  storageLimitBytes: number
  storageUsedBytes: number
}

async function signedInConvex(user: User) {
  if (!convexUrl) throw new Error('Convex is not configured.')
  return new ConvexHttpClient(convexUrl, { auth: await user.getIdToken() })
}

export async function loadWorkspace(user: User) {
  const client = await signedInConvex(user)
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

export type ProjectInvite = FunctionReturnType<typeof api.projectInvites.list>[number]

export function inviteClient(user: User, projectId: Project['projectId']) {
  return {
    list: async () => (await signedInConvex(user)).query(api.projectInvites.list, { projectId }),
    create: async (email: string) => (await signedInConvex(user)).action(api.projectInvites.create, { projectId, email }),
    revoke: async (inviteId: ProjectInvite['inviteId']) =>
      (await signedInConvex(user)).mutation(api.projectInvites.revoke, { projectId, inviteId }),
  }
}

export async function acceptProjectInvite(user: User, token: string) {
  return (await signedInConvex(user)).action(api.projectInvites.accept, { token })
}

export function inviteError(reason: unknown, fallback: string) {
  return reason instanceof ConvexError && typeof reason.data === 'string' ? reason.data : fallback
}

export type WebhookHistory = FunctionReturnType<typeof api.mediaWebhooks.history>
export type ProjectAlert = FunctionReturnType<typeof api.mediaAlerts.list>[number]

export function watchProjectAlerts(user: User, projectId: Project['projectId'],
  onUpdate: (alerts: ProjectAlert[]) => void, onError: () => void) {
  return watchAuthenticated(user, client => client.onUpdate(api.mediaAlerts.list, { projectId }, onUpdate, onError), onError)
}

export function watchMembership(user: User, projectId: Project['projectId'], onRemoved: () => void, onError: () => void) {
  return watchAuthenticated(user, client => client.onUpdate(api.projects.viewerMembership, { projectId }, member => {
    if (!member) onRemoved()
  }, onError), onError)
}

function watchAuthenticated(user: User, subscribe: (client: ConvexClient) => () => void, onError: () => void) {
  if (!convexUrl) {
    onError()
    return
  }
  const client = new ConvexClient(convexUrl)
  client.setAuth(({ forceRefreshToken }) => user.getIdToken(forceRefreshToken).catch(() => null))
  const unsubscribe = subscribe(client)
  return () => {
    unsubscribe()
    void client.close()
  }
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

export function reportEmbedFailure(playbackId: string, reason: 'lookup' | 'player' | 'stalled') {
  if (!convexUrl) return
  void new ConvexHttpClient(convexUrl).mutation(api.mediaAssets.reportEmbedFailure, { playbackId, reason })
    .catch(() => console.warn('Could not report public playback failure.'))
}

export async function publicPlayback(playbackId: string, signal?: AbortSignal) {
  return checked<Playback>(await fetch(mediaUrl(`/v1/playbacks/${encodeURIComponent(playbackId)}`), { signal }))
}

export type ProjectMember = FunctionReturnType<typeof api.projects.listMembers>['members'][number]
export type ProjectKey = FunctionReturnType<typeof api.projectKeys.list>['keys'][number]
export type LivePage = FunctionReturnType<typeof api.liveChannels.list>
export type LiveChannel = LivePage['channels'][number]
type LiveTarget = Pick<LiveChannel, 'channelId' | 'revision'>

export function projectClient(user: User, projectId: Project['projectId']) {
  async function request<T>(path: string, options: RequestInit = {}, after?: string) {
    const url = mediaUrl(path)
    url.searchParams.set('projectId', projectId)
    if (after) url.searchParams.set('after', after)
    const headers = new Headers(options.headers)
    async function send(forceRefresh = false) {
      headers.set('Authorization', `Bearer ${await user.getIdToken(forceRefresh)}`)
      return fetch(url, { ...options, headers, redirect: 'error' })
    }
    let response = await send()
    if (response.status === 401 && !options.signal?.aborted) response = await send(true)
    return checked<T>(response)
  }

  return {
    list: (after?: string) => request<{ data: Asset[]; nextCursor: string | null }>('/v1/assets', {}, after),
    limits: (signal?: AbortSignal) => request<ProjectLimits>('/v1/limits', { signal }),
    async upload(input: File, callbacks: UploadCallbacks) {
      if (input.size < 1 || input.size > maxUploadBytes) throw new Error('Choose a non-empty MP4 up to 2 GB.')
      const upload = await request<{ assetId: string; uploadUrl: string; uploadToken?: string }>('/v1/uploads', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sizeBytes: input.size }),
      })
      if (new URL(upload.uploadUrl).origin !== mediaUrl('/').origin) throw new Error('Unexpected upload origin.')
      await uploadFile(input, upload.uploadUrl, callbacks, upload.uploadToken)
      return upload.assetId
    },
    preview: (id: string) => request<Playback>(`/v1/assets/${id}/playback`, { method: 'POST' }),
    publish: (id: string) => request<Asset>(`/v1/assets/${id}/publish`, { method: 'POST' }),
    unpublish: (id: string) => request<Asset>(`/v1/assets/${id}/unpublish`, { method: 'POST' }),
    remove: (id: string) => request<void>(`/v1/assets/${id}`, { method: 'DELETE' }),
    reportError: (id: string) => request<void>(`/v1/assets/${id}/playback-errors`, { method: 'POST' }),
    retryCleanup: async (alert: ProjectAlert) =>
      (await signedInConvex(user)).mutation(api.mediaAlerts.retryCleanup, {
        projectId, alertId: alert.id, expectedAttempts: alert.attempts,
      }),
    watchWebhooks: (cursor: string | undefined, eventId: string | undefined,
      onUpdate: (history: WebhookHistory) => void, onError: () => void) =>
      watchAuthenticated(user, client => client.onUpdate(api.mediaWebhooks.history, { projectId, cursor, eventId }, onUpdate, onError), onError),
    replayWebhook: async (eventId: string, expectedAttempts: number) =>
      (await signedInConvex(user)).mutation(api.mediaWebhooks.replay, { projectId, eventId, expectedAttempts }),
    listMembers: async (cursor?: string) =>
      (await signedInConvex(user)).query(api.projects.listMembers, { projectId, cursor }),
    removeMember: async (membershipId: ProjectMember['membershipId']) =>
      (await signedInConvex(user)).mutation(api.projects.removeProjectMember, { projectId, membershipId }),
    watchChannels: (cursor: string | undefined, onUpdate: (page: LivePage) => void, onError: () => void) =>
      watchAuthenticated(user, client => client.onUpdate(api.liveChannels.list, { projectId, cursor }, onUpdate, onError), onError),
    issueStreamKey: async (target: { name: string } | LiveTarget) =>
      (await signedInConvex(user)).action(api.liveChannels.issue, { projectId, target }),
    revokeStreamKey: async ({ channelId, revision }: LiveTarget) =>
      (await signedInConvex(user)).mutation(api.liveChannels.revoke, { projectId, channelId, revision }),
    listKeys: async (revoked: boolean, cursor?: string) =>
      (await signedInConvex(user)).query(api.projectKeys.list, { projectId, revoked, cursor }),
    renameKey: async (keyId: string, name: string) =>
      (await signedInConvex(user)).mutation(api.projectKeys.rename, { projectId, keyId, name }),
    createKey: () => request<{ id: string; token: string }>('/v1/api-keys', { method: 'POST' }),
    revokeKey: (id: string) => request<void>(`/v1/api-keys/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  }
}
