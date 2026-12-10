import { randomUUID } from 'node:crypto'
import type { SQL } from 'bun'

export type MediaJob = {
  id: string
  assetId: string
  projectId: string
  attempt: number
  bucket: string | null
  objectKey: string | null
  generation: string | null
}

const leaseSeconds = 45
type TranscodeResult = { state: 'ready'; prefix: string } | { state: 'failed'; reason: string } | { state: 'queued' }

export function createJobStore(sql: SQL) {
  return {
    async claim(kind: 'transcode' | 'cleanup') {
      return sql.begin(async tx => {
        const [job] = await tx<MediaJob[]>`
          SELECT j.id, a.id AS "assetId", a.project_id AS "projectId", j.attempts + 1 AS attempt,
            u.bucket, u.object_key AS "objectKey", u.source_generation AS generation
          FROM media_jobs j JOIN media_assets a ON a.id = j.asset_id
          LEFT JOIN media_uploads u ON u.asset_id = a.id
          WHERE j.kind = ${kind}
            AND (j.state = 'queued' AND j.available_at <= now() OR j.state = 'running' AND j.lease_expires_at <= now())
            AND ((${kind} = 'transcode' AND a.deleted_at IS NULL) OR (${kind} = 'cleanup' AND a.deleted_at IS NOT NULL))
            AND (${kind} <> 'cleanup' OR NOT EXISTS (SELECT 1 FROM media_jobs active
              WHERE active.asset_id = a.id AND active.kind = 'transcode' AND active.state = 'running' AND active.lease_expires_at > now()))
          ORDER BY j.available_at, j.id LIMIT 1 FOR UPDATE OF j, a SKIP LOCKED`
        if (!job) return null
        await tx`UPDATE media_jobs SET state = 'running', attempts = ${job.attempt},
          lease_expires_at = now() + ${leaseSeconds} * interval '1 second' WHERE id = ${job.id}`
        if (kind === 'transcode') await tx`UPDATE media_assets SET state = 'processing' WHERE id = ${job.assetId}`
        return job
      })
    },

    async renew(job: MediaJob) {
      const rows = await sql`UPDATE media_jobs SET lease_expires_at = now() + ${leaseSeconds} * interval '1 second'
        WHERE id = ${job.id} AND attempts = ${job.attempt} AND state = 'running' AND lease_expires_at > now()
        RETURNING id`
      return rows.length > 0
    },

    async finishCleanup(job: MediaJob, success: boolean) {
      const state = success ? 'done' : job.attempt >= 8 ? 'failed' : 'queued'
      await sql`UPDATE media_jobs SET state = ${state}, lease_expires_at = NULL,
        available_at = now() + ${Math.min(300, 2 ** job.attempt)} * interval '1 second'
        WHERE id = ${job.id} AND attempts = ${job.attempt} AND state = 'running' AND lease_expires_at > now()`
    },

    async finishTranscode(job: MediaJob, result: TranscodeResult) {
      return sql.begin(async tx => {
        const [current] = await tx<{ deleted: boolean }[]>`
          SELECT a.deleted_at IS NOT NULL AS deleted FROM media_jobs j JOIN media_assets a ON a.id = j.asset_id
          WHERE j.id = ${job.id} AND j.attempts = ${job.attempt} AND j.state = 'running' AND j.lease_expires_at > now()
          FOR UPDATE OF j, a`
        if (!current) return false
        if (current.deleted) {
          await tx`UPDATE media_jobs SET state = 'done', lease_expires_at = NULL WHERE id = ${job.id}`
          return false
        }
        if (result.state === 'queued') {
          await tx`UPDATE media_assets SET state = 'queued' WHERE id = ${job.assetId}`
          await tx`UPDATE media_jobs SET state = 'queued', lease_expires_at = NULL,
            available_at = now() + ${2 ** job.attempt} * interval '1 second' WHERE id = ${job.id}`
          return true
        }
        if (result.state === 'ready') {
          await tx`UPDATE media_assets SET state = 'ready', output_prefix = ${result.prefix}, ready_at = now()
            WHERE id = ${job.assetId}`
        } else {
          await tx`UPDATE media_assets SET state = 'failed', failure_reason = ${result.reason} WHERE id = ${job.assetId}`
        }
        const id = randomUUID()
        const type = `asset.${result.state}`
        const payload = { id, type, createdAt: new Date().toISOString(), data: { assetId: job.assetId, status: result.state } }
        await tx`INSERT INTO media_events (id, asset_id, type, payload)
          VALUES (${id}, ${job.assetId}, ${type}, ${JSON.stringify(payload)}::text::jsonb)`
        await tx`UPDATE media_jobs SET state = ${result.state === 'ready' ? 'done' : 'failed'}, lease_expires_at = NULL WHERE id = ${job.id}`
        return true
      })
    },
  }
}
