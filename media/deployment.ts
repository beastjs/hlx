// Public routing information only. Production remains disabled until the
// provisioned project IDs are reviewed here. Never put credentials in this file.
export const staging = {
  convex: 'wooden-sockeye-108',
  firebase: 'hlx-1202',
  app: 'https://hlx.phtn458.workers.dev',
  media: 'https://hlx-media-staging.phtn458.workers.dev',
  upstream: 'https://hlx-origin-staging.livesnapsnow.com',
}

export const production = {
  convex: 'wry-hamster-217',
  firebase: 'hlx-production-phtn',
  firebaseAppId: '1:693641912913:web:0d65d6fe77645ef8304e70',
  firebaseWebKeySha256: '505cce74189ea73d094368e692b288ab9c422125c55f7b083fa8fd3a9a0a8348',
  r2AccessIdSha256: 'fe8b34c01d8d68239c264aab768f06e9d98225a248577d5d62c3da3e8058515c',
  app: 'https://hlx-production.phtn458.workers.dev',
  media: 'https://hlx-media-production.phtn458.workers.dev',
  upstream: 'https://hlx-origin-production.livesnapsnow.com',
  originals: 'hlx-production-originals',
  renditions: 'hlx-production-renditions',
  backups: 'hlx-production-convex-backups',
  endpoint: 'https://c23c4b0675fa2c6e7530e74e31bc17c5.r2.cloudflarestorage.com',
}

export function productionReady(target = production) {
  return /^[a-z][a-z0-9-]+$/.test(target.convex) && ![staging.convex, 'next-goldfish-589'].includes(target.convex)
    && /^[a-z][a-z0-9-]+$/.test(target.firebase) && target.firebase !== staging.firebase
    && /^[a-f0-9]{64}$/.test(target.firebaseWebKeySha256) && /^[a-f0-9]{64}$/.test(target.r2AccessIdSha256)
    && /^1:\d+:web:[a-f0-9]+$/.test(target.firebaseAppId) && !target.firebaseAppId.startsWith('1:543267453210:')
}

type Settings = Record<string, string | undefined>

export function productionToken(value: string | undefined, purpose: string) {
  const prefix = 'prod_' + purpose + '_'
  return !!value && value.startsWith(prefix) && /^[a-f0-9]{64}$/.test(value.slice(prefix.length))
}

export function backendMatches(env: Settings, target = production) {
  const cloud = 'https://' + target.convex + '.convex.cloud'
  if (env.CONVEX_CLOUD_URL !== cloud) {
    return !target.firebase || env.FIREBASE_PROJECT_ID !== target.firebase
  }
  return productionReady(target) && env.FIREBASE_PROJECT_ID === target.firebase
}

export function checkBackend(env: Settings, target = production) {
  if (!backendMatches(env, target)) return false
  const productionCloud = env.CONVEX_CLOUD_URL === 'https://' + target.convex + '.convex.cloud'
  if (productionCloud !== (env.HLX_ENVIRONMENT === 'production')) return false
  const token = env.HLX_MEDIA_SERVICE_TOKEN
  return env.HLX_ENVIRONMENT === 'production' ? productionToken(token, 'service') : !token?.startsWith('prod_')
}

export function edgeMatches(origin: string, env: Settings, target = production) {
  if (origin === target.media || env.HLX_ENVIRONMENT === 'production') {
    return productionReady(target) && origin === target.media &&
      env.HLX_ENVIRONMENT === 'production' && env.HLX_DASHBOARD_ORIGIN === target.app &&
      env.HLX_MEDIA_UPSTREAM === target.upstream && productionToken(env.HLX_EDGE_METADATA_TOKEN, 'edge')
  }
  return env.HLX_DASHBOARD_ORIGIN !== target.app && env.HLX_MEDIA_UPSTREAM !== target.upstream &&
    !env.HLX_EDGE_METADATA_TOKEN?.startsWith('prod_')
}
