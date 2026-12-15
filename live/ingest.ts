// Shared by Convex and the relay. Only the public OBS server URL can reach the dashboard.
export function ingestUrl(value: string | undefined) {
  if (value === undefined) return null
  const match = /^rtmps:\/\/([a-z0-9.-]+)(?::([1-9]\d{0,4}))?\/live$/.exec(value)
  const host = match?.[1] ?? ''
  const labels = host.split('.')
  if (!match || host.length > 253 || labels.length < 2 || !/^[a-z]{2,63}$/.test(labels.at(-1)!) ||
      labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ||
      Number(match[2] ?? 443) > 65535) {
    throw new Error('Expected an RTMPS server URL such as rtmps://ingest.example.com:443/live.')
  }
  return value
}
