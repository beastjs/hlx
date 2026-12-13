import { production } from './deployment'

export const edgeOriginHeader = 'HLX-Media-Origin'

// Detect a tunnel routed to the wrong service. This is a routing check only.
// Older staging Workers and local clients may omit the marker during rollout.
export function acceptsEdgeOrigin(request: Request, mediaOrigin: string) {
  const forwarded = request.headers.get(edgeOriginHeader)
  return forwarded === mediaOrigin || (forwarded === null && mediaOrigin !== production.media)
}

export const edgeTokenHeader = 'HLX-Edge-Metadata-Token'

export function matchesToken(supplied: string | null, token?: string) {
  if (!token || !supplied || supplied.length !== token.length) return false

  let mismatch = 0
  for (let index = 0; index < token.length; index++) {
    mismatch |= token.charCodeAt(index) ^ supplied.charCodeAt(index)
  }
  return mismatch === 0
}

export function isEdgeRequest(request: Request, token?: string) {
  return matchesToken(request.headers.get(edgeTokenHeader), token)
}
