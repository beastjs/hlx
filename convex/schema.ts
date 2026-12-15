import { defineSchema, defineTable } from 'convex/server'
import { v } from 'convex/values'

export const projectRole = v.union(v.literal('owner'), v.literal('member'))
export const theme = v.union(v.literal('system'), v.literal('light'), v.literal('dark'))
export const assetState = v.union(v.literal('awaiting_upload'), v.literal('queued'), v.literal('processing'), v.literal('ready'), v.literal('failed'))
export const jobKind = v.union(v.literal('transcode'), v.literal('cleanup'))
export const webhookOutcome = v.union(v.literal('delivered'), v.literal('retry'), v.literal('failed'))
const jobState = v.union(v.literal('queued'), v.literal('running'), v.literal('done'), v.literal('failed'))
export const deliveryState = v.union(v.literal('pending'), v.literal('sending'), v.literal('delivered'), v.literal('failed'))
export const eventType = v.union(v.literal('asset.ready'), v.literal('asset.failed'))
export const uptimeKey = v.union(v.literal('staging'), v.literal('playback'), v.literal('backup'), v.literal('cleanup'), v.literal('upload'))
export const alertKind = v.union(v.literal('stalled_encode'), v.literal('failed_webhook'), v.literal('failed_cleanup'))
const partBinding = v.object({ offset: v.number(), size: v.number(), partNumber: v.number(), digest: v.string() })

export default defineSchema({
  users: defineTable({
    issuer: v.string(),
    subject: v.string(),
    displayName: v.union(v.string(), v.null()),
    theme,
  }).index('by_issuer_and_subject', ['issuer', 'subject']),
  projects: defineTable({
    name: v.string(),
  }),
  memberships: defineTable({
    projectId: v.id('projects'),
    userId: v.id('users'),
    role: projectRole,
  }).index('by_user_and_project', ['userId', 'projectId'])
    .index('by_project', ['projectId']),
  projectInvites: defineTable({
    projectId: v.id('projects'),
    email: v.string(),
    tokenHash: v.string(),
    expiresAt: v.number(),
    state: v.union(v.literal('pending'), v.literal('accepted'), v.literal('revoked')),
    acceptedBy: v.optional(v.id('users')),
  }).index('by_token_hash', ['tokenHash'])
    .index('by_project_and_recipient', ['projectId', 'acceptedBy'])
    .index('by_project_and_state_and_expiry', ['projectId', 'state', 'expiresAt']),
  mediaAssets: defineTable({
    assetId: v.string(),
    projectId: v.id('projects'),
    state: assetState,
    createdAt: v.number(),
    uploadExpiresAt: v.optional(v.number()),
    deletedAt: v.union(v.number(), v.null()),
    playbackId: v.optional(v.string()),
    lastEmbedFailureAt: v.optional(v.number()),
    outputPrefix: v.optional(v.string()),
    failureReason: v.optional(v.string()),
    readyAt: v.optional(v.number()),
    quotaSource: v.optional(v.union(v.literal('reserved'), v.literal('released'))),
    quotaOutputs: v.optional(v.array(v.object({ attempt: v.number(), bytes: v.number() }))),
  }).index('by_asset_id', ['assetId'])
    .index('by_state_deleted_and_upload_expiry', ['state', 'deletedAt', 'uploadExpiresAt'])
    .index('by_playback_id', ['playbackId'])
    .index('by_project_and_created', ['projectId', 'createdAt'])
    .index('by_project_state_and_quota_source', ['projectId', 'state', 'quotaSource'])
    .index('by_project_and_state_and_ready', ['projectId', 'state', 'readyAt'])
    .index('by_project_and_deleted_and_created_and_asset', ['projectId', 'deletedAt', 'createdAt', 'assetId']),
  mediaUploads: defineTable({
    uploadId: v.string(),
    assetId: v.string(),
    bucket: v.string(),
    objectKey: v.string(),
    sizeBytes: v.number(),
    multipartId: v.string(),
    tokenHash: v.string(),
    nextOffset: v.number(),
    partsRecorded: v.number(),
    pending: v.optional(partBinding),
    generation: v.optional(v.string()),
    completedAt: v.optional(v.number()),
  }).index('by_upload_id', ['uploadId'])
    .index('by_asset_id', ['assetId'])
    .index('by_bucket_and_object_key', ['bucket', 'objectKey']),
  mediaParts: defineTable({
    uploadId: v.string(),
    offset: v.number(),
    size: v.number(),
    partNumber: v.number(),
    digest: v.string(),
    etag: v.string(),
  }).index('by_upload_and_number', ['uploadId', 'partNumber']),
  liveChannels: defineTable({
    projectId: v.id('projects'), name: v.string(), playbackId: v.string(),
    keyHash: v.optional(v.string()), keyDeployment: v.optional(v.string()),
    revision: v.number(), issuedAt: v.number(), revokedAt: v.optional(v.number()),
    session: v.optional(v.object({ connectionId: v.string(), startedAt: v.number(), expiresAt: v.number() })),
  }).index('by_project', ['projectId']).index('by_playback', ['playbackId']),
  mediaApiKeys: defineTable({
    keyId: v.string(),
    projectId: v.id('projects'),
    tokenHash: v.string(),
    name: v.optional(v.string()),
    revokedAt: v.optional(v.number()),
  }).index('by_key_id', ['keyId'])
    .index('by_project_and_revoked', ['projectId', 'revokedAt'])
    .index('by_token_hash', ['tokenHash']),
  mediaJobs: defineTable({
    jobId: v.string(),
    assetId: v.string(),
    kind: jobKind,
    state: jobState,
    attempts: v.number(),
    availableAt: v.number(),
    startedAt: v.optional(v.number()),
    cleanupRetryAfter: v.optional(v.number()),
    stallAlerted: v.optional(v.literal(true)),
  }).index('by_job_id', ['jobId'])
    .index('by_asset_and_kind', ['assetId', 'kind'])
    .index('by_kind_and_state_and_available', ['kind', 'state', 'availableAt'])
    .index('by_kind_state_and_cleanup_retry', ['kind', 'state', 'cleanupRetryAfter'])
    .index('by_kind_state_stall_and_available', ['kind', 'state', 'stallAlerted', 'availableAt'])
    .index('by_kind_state_stall_and_started', ['kind', 'state', 'stallAlerted', 'startedAt']),
  mediaEvents: defineTable({
    eventId: v.string(),
    assetId: v.string(),
    projectId: v.id('projects'),
    type: eventType,
    body: v.string(),
  }).index('by_event_id', ['eventId'])
    .index('by_project', ['projectId']),
  mediaWebhookEndpoints: defineTable({
    projectId: v.id('projects'),
    url: v.string(),
    secret: v.string(),
  }).index('by_project', ['projectId']),
  mediaWebhookDeliveries: defineTable({
    eventId: v.string(),
    state: deliveryState,
    attempts: v.number(),
    availableAt: v.number(),
    replayAfter: v.optional(v.number()),
    alertRecorded: v.optional(v.literal(true)),
  }).index('by_event_id', ['eventId'])
    .index('by_state_and_available', ['state', 'availableAt'])
    .index('by_state_alert_and_available', ['state', 'alertRecorded', 'availableAt']),
  mediaWebhookAttempts: defineTable({
    eventId: v.string(),
    attempt: v.number(),
    status: v.union(v.number(), v.null()),
    outcome: webhookOutcome,
    replay: v.optional(v.boolean()),
  }).index('by_event_and_attempt', ['eventId', 'attempt']),
  mediaPlaybackDaily: defineTable({
    projectId: v.id('projects'),
    day: v.string(),
    bytes: v.number(),
    cacheBytes: v.optional(v.number()),
    errors: v.number(),
  }).index('by_project_and_day', ['projectId', 'day']),
  mediaProjectQuotas: defineTable({
    projectId: v.id('projects'),
    revision: v.number(),
    reservedBytes: v.number(),
    uploadLimit: v.number(),
    storageLimitBytes: v.number(),
  }).index('by_project', ['projectId']),
  mediaUptimeState: defineTable({
    key: uptimeKey,
    uploadSlot: v.optional(v.number()),
    checkedAt: v.number(),
    outage: v.optional(v.object({
      messageId: v.optional(v.string()),
      attempt: v.optional(v.object({ id: v.string(), expiresAt: v.number() })),
    })),
  }).index('by_key', ['key']),
  mediaAlerts: defineTable({
    projectId: v.id('projects'),
    sourceId: v.string(),
    kind: alertKind,
    assetId: v.string(),
    detectedAt: v.number(),
    cleanupRetrying: v.optional(v.boolean()),
    resolvedAt: v.union(v.number(), v.null()),
    eventType: v.union(eventType, v.null()),
    status: v.union(v.number(), v.null()),
    attempts: v.number(),
  }).index('by_kind_and_source', ['kind', 'sourceId'])
    .index('by_kind_and_resolved', ['kind', 'resolvedAt'])
    .index('by_project_and_resolved_and_detected', ['projectId', 'resolvedAt', 'detectedAt']),
})
