import { createHash } from 'node:crypto'
import { production, productionReady, productionToken } from './deployment'

type Settings = Record<string, string | undefined>

function checkFingerprint(env: Settings, key: string, expected: string) {
  const value = env[key]
  if (!value || createHash('sha256').update(value).digest('hex') !== expected) {
    throw new Error('Unrecognized production value for ' + key)
  }
}

function requireSettings(env: Settings, expected: Record<string, string>) {
  for (const [key, value] of Object.entries(expected)) {
    if (env[key] !== value) throw new Error('Production configuration mismatch for ' + key)
  }
}

export function checkDashboard(env: Settings, target = production) {
  if (!productionReady(target)) throw new Error('Verify the production Convex and Firebase assignments and the R2 access key fingerprint first.')
  const expected = {
    PUBLIC_HLX_MEDIA_ORIGIN: target.media,
    PUBLIC_CONVEX_URL: 'https://' + target.convex + '.convex.cloud',
    PUBLIC_FIREBASE_PROJECT_ID: target.firebase,
    PUBLIC_FIREBASE_AUTH_DOMAIN: target.firebase + '.firebaseapp.com',
    PUBLIC_FIREBASE_APP_ID: target.firebaseAppId,
    PUBLIC_FIREBASE_MESSAGING_SENDER_ID: target.firebaseAppId.split(':')[1]!,
    PUBLIC_FIREBASE_STORAGE_BUCKET: target.firebase + '.firebasestorage.app',
  }
  requireSettings(env, expected)
  checkFingerprint(env, 'PUBLIC_FIREBASE_API_KEY', target.firebaseWebKeySha256)
  for (const key of Object.keys(env)) {
    if (key.startsWith('PUBLIC_') && key !== 'PUBLIC_FIREBASE_API_KEY' && !Object.hasOwn(expected, key)) {
      throw new Error('Unexpected public production setting ' + key)
    }
  }
}

export function checkRunner(env: Settings, productionMode: boolean, target = production) {
  if (!productionMode) {
    if (env.HLX_ENVIRONMENT && !['staging', 'local'].includes(env.HLX_ENVIRONMENT)) {
      throw new Error('Use the production runner command for production settings.')
    }
    const urls = [env.HLX_APP_ORIGIN, env.HLX_MEDIA_PUBLIC_ORIGIN, env.CONVEX_URL, env.CONVEX_SITE_URL]
    const reserved = [target.app, target.media, 'https://' + target.convex + '.convex.cloud',
      'https://' + target.convex + '.convex.site']
    const reservedBuckets = [target.originals, target.renditions, target.backups]
    const accessId = env.HLX_R2_ACCESS_KEY_ID?.trim()
    if ((accessId && createHash('sha256').update(accessId).digest('hex') === target.r2AccessIdSha256) ||
        urls.some(url => url && reserved.includes(new URL(url).origin)) ||
        [env.HLX_SOURCE_BUCKET, env.HLX_OUTPUT_BUCKET].some(bucket => bucket && reservedBuckets.includes(bucket.trim())) ||
        env.HLX_MEDIA_SERVICE_TOKEN?.startsWith('prod_') || (target.firebase && env.FIREBASE_PROJECT_ID === target.firebase)) {
      throw new Error('Production resources require the production runner command.')
    }
    return
  }

  if (!productionReady(target)) throw new Error('Verify the production Convex and Firebase assignments and the R2 access key fingerprint first.')
  requireSettings(env, {
    HLX_ENVIRONMENT: 'production',
    HLX_APP_ORIGIN: target.app,
    HLX_MEDIA_PUBLIC_ORIGIN: target.media,
    FIREBASE_PROJECT_ID: target.firebase,
    CONVEX_URL: 'https://' + target.convex + '.convex.cloud',
    CONVEX_SITE_URL: 'https://' + target.convex + '.convex.site',
    HLX_R2_ENDPOINT: target.endpoint,
    HLX_SOURCE_BUCKET: target.originals,
    HLX_OUTPUT_BUCKET: target.renditions,
    HLX_MEDIA_HOST: '127.0.0.1',
    HLX_MEDIA_PORT: '3051',
  })
  if (env.FIREBASE_AUTH_EMULATOR_HOST) throw new Error('Disable the Firebase emulator for production.')
  checkFingerprint(env, 'HLX_R2_ACCESS_KEY_ID', target.r2AccessIdSha256)
  if (!env.HLX_R2_SECRET_ACCESS_KEY?.trim()) throw new Error('Missing production credential HLX_R2_SECRET_ACCESS_KEY.')
  for (const [key, purpose] of Object.entries({
    HLX_MEDIA_SERVICE_TOKEN: 'service', HLX_EDGE_METADATA_TOKEN: 'edge', HLX_PLAYBACK_SECRET: 'playback',
  })) {
    if (!productionToken(env[key], purpose)) throw new Error('Invalid production credential ' + key)
  }
}
