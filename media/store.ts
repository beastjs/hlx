import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { SQL } from 'bun'

type AssetState = 'awaiting_upload' | 'queued' | 'processing' | 'ready' | 'failed'

type AssetRow = {
  id: string
  state: AssetState
  createdAt: Date
  playbackId: string | null
  failureReason: string | null
}

export const keyPrefix = 'hlx_'
const pageSize = 50

function hashToken(token: string) {
  return createHash('sha256').update(token).digest('hex')
}

export function createMediaStore(sql: SQL, appOrigin: string) {
  const assetColumns = sql`id, state, created_at AS "createdAt", playback_id AS "playbackId",
    failure_reason AS "failureReason"`

  function publicAsset(row: AssetRow) {
    return {
      ...row,
      embedUrl: row.playbackId ? new URL(`/embed/${row.playbackId}`, appOrigin).href : null,
    }
  }

  return {
    async privateOutput(assetId: string, projectId?: string) {
      const [asset] = await sql<{ prefix: string; projectId: string }[]>`
        SELECT output_prefix AS prefix, project_id AS "projectId" FROM media_assets
        WHERE id = ${assetId} AND state = 'ready' AND deleted_at IS NULL
        ${projectId ? sql`AND project_id = ${projectId}` : sql``}`
      return asset ?? null
    },

    async publicOutput(playbackId: string) {
      const [asset] = await sql<{ prefix: string; projectId: string }[]>`
        SELECT output_prefix AS prefix, project_id AS "projectId" FROM media_assets
        WHERE playback_id = ${playbackId} AND state = 'ready' AND deleted_at IS NULL`
      return asset ?? null
    },

    async recordPlayback(projectId: string, bytes: number, errors: number) {
      await sql`INSERT INTO media_playback_daily (project_id, origin_bytes, player_errors) VALUES (${projectId}, ${bytes}, ${errors})
        ON CONFLICT (project_id, day) DO UPDATE SET origin_bytes = media_playback_daily.origin_bytes + excluded.origin_bytes,
        player_errors = media_playback_daily.player_errors + excluded.player_errors`
    },

    async deletedUpload(bucket: string, objectKey: string) {
      const rows = await sql`SELECT 1 FROM media_uploads u JOIN media_assets a ON a.id = u.asset_id
        WHERE u.bucket = ${bucket} AND u.object_key = ${objectKey} AND a.deleted_at IS NOT NULL`
      return rows.length > 0
    },

    async createUpload(input: { projectId: string; assetId: string; uploadId: string; bucket: string; objectKey: string; sizeBytes: number }) {
      await sql.begin(async transaction => {
        await transaction`INSERT INTO media_assets (id, project_id) VALUES (${input.assetId}, ${input.projectId})`
        await transaction`INSERT INTO media_uploads (id, asset_id, bucket, object_key, size_bytes)
          VALUES (${input.uploadId}, ${input.assetId}, ${input.bucket}, ${input.objectKey}, ${input.sizeBytes})`
      })
    },

    async awaitingUpload(bucket: string, objectKey: string) {
      const rows = await sql`SELECT 1 FROM media_uploads u JOIN media_assets a ON a.id = u.asset_id
        WHERE u.bucket = ${bucket} AND u.object_key = ${objectKey} AND a.state = 'awaiting_upload' AND a.deleted_at IS NULL`
      return rows.length > 0
    },

    async finishUpload(bucket: string, objectKey: string, generation: string, size: number) {
      await sql.begin(async transaction => {
        const [upload] = await transaction<{ id: string; assetId: string; sizeBytes: number | bigint }[]>`
          SELECT u.id, a.id AS "assetId", u.size_bytes AS "sizeBytes"
          FROM media_uploads u JOIN media_assets a ON a.id = u.asset_id
          WHERE u.bucket = ${bucket} AND u.object_key = ${objectKey} AND a.state = 'awaiting_upload' AND a.deleted_at IS NULL
          FOR UPDATE OF a, u`
        if (!upload) return
        await transaction`UPDATE media_uploads SET source_generation = ${generation}, completed_at = now() WHERE id = ${upload.id}`

        if (size !== Number(upload.sizeBytes)) {
          await transaction`UPDATE media_assets SET state = 'failed', failure_reason = 'Uploaded file size did not match the request.' WHERE id = ${upload.assetId}`
          const eventId = randomUUID()
          const payload = { id: eventId, type: 'asset.failed', createdAt: new Date().toISOString(), data: { assetId: upload.assetId, status: 'failed' } }
          await transaction`INSERT INTO media_events (id, asset_id, type, payload) VALUES (${eventId}, ${upload.assetId}, 'asset.failed', ${JSON.stringify(payload)}::text::jsonb)`
          return
        }

        await transaction`UPDATE media_assets SET state = 'queued' WHERE id = ${upload.assetId}`
        await transaction`INSERT INTO media_jobs (id, asset_id, kind) VALUES (${randomUUID()}, ${upload.assetId}, 'transcode')`
      })
    },

    async resolveKey(token: string) {
      const [key] = await sql<{ projectId: string }[]>`
        SELECT project_id AS "projectId" FROM media_api_keys
        WHERE token_hash = ${hashToken(token)} AND revoked_at IS NULL
      `
      return key?.projectId ?? null
    },

    async issueKey(projectId: string) {
      const id = randomUUID()
      const token = `${keyPrefix}${randomBytes(32).toString('base64url')}`
      await sql`INSERT INTO media_api_keys (id, project_id, token_hash) VALUES (${id}, ${projectId}, ${hashToken(token)})`
      return { id, token }
    },

    async revokeKey(projectId: string, keyId: string) {
      const rows = await sql`
        UPDATE media_api_keys SET revoked_at = COALESCE(revoked_at, now())
        WHERE id = ${keyId} AND project_id = ${projectId} RETURNING id
      `
      return rows.length > 0
    },

    async listAssets(projectId: string, after: string | null) {
      if (after) {
        const [cursor] = await sql`SELECT id FROM media_assets WHERE id = ${after} AND project_id = ${projectId}`
        if (!cursor) return null
      }

      const rows = await sql<AssetRow[]>`
        SELECT ${assetColumns} FROM media_assets
        WHERE project_id = ${projectId} AND deleted_at IS NULL
        ${after ? sql`AND (created_at, id) < (SELECT created_at, id FROM media_assets
          WHERE id = ${after} AND project_id = ${projectId})` : sql``}
        ORDER BY created_at DESC, id DESC LIMIT ${pageSize + 1}
      `
      const page = rows.slice(0, pageSize)
      return { data: page.map(publicAsset), nextCursor: rows.length > pageSize ? page.at(-1)!.id : null }
    },

    async getAsset(projectId: string, assetId: string) {
      const [row] = await sql<AssetRow[]>`
        SELECT ${assetColumns} FROM media_assets
        WHERE id = ${assetId} AND project_id = ${projectId} AND deleted_at IS NULL
      `
      return row ? publicAsset(row) : null
    },

    async publishAsset(projectId: string, assetId: string) {
      const [row] = await sql<AssetRow[]>`
        UPDATE media_assets SET playback_id = COALESCE(playback_id, ${randomUUID()})
        WHERE id = ${assetId} AND project_id = ${projectId} AND deleted_at IS NULL AND state = 'ready'
        RETURNING ${assetColumns}
      `
      if (row) return { kind: 'published' as const, asset: publicAsset(row) }

      const [existing] = await sql`
        SELECT id FROM media_assets WHERE id = ${assetId} AND project_id = ${projectId} AND deleted_at IS NULL
      `
      return { kind: existing ? 'notReady' as const : 'missing' as const }
    },

    async deleteAsset(projectId: string, assetId: string) {
      return sql.begin(async transaction => {
        const [row] = await transaction`
          UPDATE media_assets SET deleted_at = now()
          WHERE id = ${assetId} AND project_id = ${projectId} AND deleted_at IS NULL RETURNING id
        `
        if (row) {
          await transaction`
            INSERT INTO media_jobs (id, asset_id, kind) VALUES (${randomUUID()}, ${assetId}, 'cleanup')
          `
          return true
        }

        const [deleted] = await transaction`
          SELECT id FROM media_assets WHERE id = ${assetId} AND project_id = ${projectId} AND deleted_at IS NOT NULL
        `
        return Boolean(deleted)
      })
    },
  }
}

export type MediaStore = ReturnType<typeof createMediaStore>
