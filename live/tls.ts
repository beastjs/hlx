import { X509Certificate, createPrivateKey } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { isIPv4 } from 'node:net'
import { isAbsolute } from 'node:path'
import { connect } from 'node:tls'
import { ingestUrl } from './ingest'

export type SecureIngest = ReturnType<typeof secureIngest>

export function secureIngest(env: Record<string, string | undefined>) {
  const url = ingestUrl(env.HLX_LIVE_INGEST_URL)
  const address = env.HLX_LIVE_RTMPS_BIND
  const cert = env.HLX_LIVE_TLS_CERT
  const key = env.HLX_LIVE_TLS_KEY
  if (!url || !address || !cert || !key || !isAbsolute(cert) || !isAbsolute(key)) {
    throw new Error('Set HLX_LIVE_INGEST_URL, HLX_LIVE_RTMPS_BIND and absolute HLX_LIVE_TLS_CERT and HLX_LIVE_TLS_KEY paths.')
  }
  const [ip, port, extra] = address.split(':')
  if (!isIPv4(ip!) || !port || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535 || extra !== undefined) {
    throw new Error('Use an IPv4 address and port for HLX_LIVE_RTMPS_BIND.')
  }
  const permissions = statSync(key)
  if (!permissions.isFile() || (permissions.mode & 0o077) !== 0) throw new Error('Keep the TLS private key owner-only.')
  const leaf = new X509Certificate(readFileSync(cert))
  const hostname = new URL(url).hostname
  if (!leaf.checkHost(hostname, { subject: 'never' }) || Date.parse(leaf.validFrom) > Date.now() ||
      Date.parse(leaf.validTo) <= Date.now()) throw new Error('The TLS certificate is not valid for the ingest hostname and current date.')
  if (!leaf.checkPrivateKey(createPrivateKey(readFileSync(key)))) throw new Error('The TLS certificate and private key do not match.')
  return {
    url, hostname, ip: ip === '0.0.0.0' ? '127.0.0.1' : ip!, port: Number(port),
    settings: { rtmpEncryption: 'strict', rtmpsAddress: address, rtmpServerCert: cert, rtmpServerKey: key },
  }
}

// Check the certificate actually presented by the listener, including the chain.
// Only the loopback rehearsal supplies a private test CA.
export function verifyListener(target: SecureIngest, ca?: Buffer) {
  return new Promise<void>((resolve, reject) => {
    const socket = connect({ host: target.ip, port: target.port, servername: target.hostname,
      minVersion: 'TLSv1.2', rejectUnauthorized: true, ...(ca ? { ca } : {}) })
    socket.setTimeout(5000, () => socket.destroy(new Error('RTMPS handshake timed out.')))
    socket.once('error', reject)
    socket.once('secureConnect', () => {
      if (socket.authorized) resolve()
      else reject(new Error('The RTMPS certificate is untrusted.'))
      socket.destroy()
    })
    socket.once('close', () => reject(new Error('RTMPS listener closed before verification.')))
  })
}
