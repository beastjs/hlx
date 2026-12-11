import type { OutputQuotaDecision, QuotaReading } from './quota'

export type MediaJob = {
  id: string
  assetId: string
  projectId: string
  attempt: number
  bucket: string | null
  objectKey: string | null
  generation: string | null
  multipartId: string | null
}

export type TranscodeResult = { state: 'ready'; prefix: string } | { state: 'failed'; reason: string } | { state: 'queued' }

export interface JobStore {
  claim(kind: 'transcode' | 'cleanup'): Promise<MediaJob | null>
  renew(job: MediaJob): Promise<boolean>
  reserveOutput(job: MediaJob, sizeBytes: number, reading: QuotaReading): Promise<OutputQuotaDecision>
  releaseOutput(job: MediaJob): Promise<void>
  finishTranscode(job: MediaJob, result: TranscodeResult): Promise<boolean>
  finishCleanup(job: MediaJob, success: boolean): Promise<void>
}
