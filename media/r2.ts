import {
  AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand,
  DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand,
  S3Client, UploadPartCommand,
} from '@aws-sdk/client-s3'

function missing(reason: unknown) {
  return (reason as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode === 404
}

export function createR2(endpoint: string, accessKeyId: string, secretAccessKey: string, buckets: readonly string[]) {
  // Jobs carry persisted source bucket names. A stale or restored row must
  // never expand the runner's storage scope, including on cleanup.
  const allowed = new Set(buckets)
  function checked(bucket: string) {
    if (!allowed.has(bucket)) throw new Error('Bucket outside this runner’s storage scope.')
    return bucket
  }

  const client = new S3Client({ endpoint, region: 'auto', credentials: { accessKeyId, secretAccessKey },
    forcePathStyle: true, requestChecksumCalculation: 'WHEN_REQUIRED', responseChecksumValidation: 'WHEN_REQUIRED' })

  return {
    async createMultipart(bucket: string, key: string) {
      const result = await client.send(new CreateMultipartUploadCommand({ Bucket: checked(bucket), Key: key, ContentType: 'video/mp4' }))
      if (!result.UploadId) throw new Error('R2 did not return an upload ID.')
      return result.UploadId
    },
    async uploadPart(bucket: string, key: string, uploadId: string, number: number, data: Uint8Array) {
      const result = await client.send(new UploadPartCommand({ Bucket: checked(bucket), Key: key, UploadId: uploadId,
        PartNumber: number, Body: data, ContentLength: data.byteLength }))
      if (!result.ETag) throw new Error('R2 did not return a part ETag.')
      return result.ETag
    },
    async completeMultipart(bucket: string, key: string, uploadId: string, parts: { partNumber: number; etag: string }[]) {
      await client.send(new CompleteMultipartUploadCommand({ Bucket: checked(bucket), Key: key, UploadId: uploadId,
        MultipartUpload: { Parts: parts.map(part => ({ PartNumber: part.partNumber, ETag: part.etag })) } }))
    },
    async abortMultipart(bucket: string, key: string, uploadId: string) {
      try { await client.send(new AbortMultipartUploadCommand({ Bucket: checked(bucket), Key: key, UploadId: uploadId })) }
      catch (reason) { if (!missing(reason)) throw reason }
    },
    async head(bucket: string, key: string) {
      try {
        const result = await client.send(new HeadObjectCommand({ Bucket: checked(bucket), Key: key }))
        return result.ETag && result.ContentLength !== undefined ? { etag: result.ETag, size: result.ContentLength } : null
      } catch (reason) { if (missing(reason)) return null; throw reason }
    },
    async read(bucket: string, key: string, etag?: string, signal?: AbortSignal) {
      try {
        const result = await client.send(new GetObjectCommand({ Bucket: checked(bucket), Key: key, IfMatch: etag }), { abortSignal: signal })
        if (!result.Body) return null
        const headers = new Headers()
        if (result.ContentLength !== undefined) headers.set('Content-Length', String(result.ContentLength))
        return new Response(result.Body.transformToWebStream() as ReadableStream<Uint8Array>, { headers })
      } catch (reason) { if (missing(reason)) return null; throw reason }
    },
    async write(bucket: string, key: string, body: Blob, contentType: string, signal?: AbortSignal) {
      await client.send(new PutObjectCommand({ Bucket: checked(bucket), Key: key, Body: new Uint8Array(await body.arrayBuffer()),
        ContentType: contentType, IfNoneMatch: '*' }), { abortSignal: signal })
    },
    async delete(bucket: string, key: string, etag?: string) {
      try {
        if (etag) {
          const object = await client.send(new HeadObjectCommand({ Bucket: checked(bucket), Key: key, IfMatch: etag }))
          if (object.ETag !== etag) throw new Error('The R2 object changed before cleanup.')
        }
        // Object keys are assigned once per upload or processing attempt.
        await client.send(new DeleteObjectCommand({ Bucket: checked(bucket), Key: key }))
      } catch (reason) { if (!missing(reason)) throw reason }
    },
    async list(bucket: string, prefix: string, pageToken?: string) {
      if (!prefix.endsWith('/')) throw new Error('A directory prefix is required to list media.')
      const result = await client.send(new ListObjectsV2Command({ Bucket: checked(bucket), Prefix: prefix, ContinuationToken: pageToken, MaxKeys: 1000 }))
      const objects = result.Contents ?? []
      const bytes = objects.every(object => object.Size !== undefined)
        ? objects.reduce((sum, object) => sum + (object.Size ?? 0), 0) : null
      return { keys: objects.flatMap(object => object.Key ? [object.Key] : []), bytes, nextPageToken: result.NextContinuationToken }
    },
  }
}

export type R2Storage = ReturnType<typeof createR2>
