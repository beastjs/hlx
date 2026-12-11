export const edgeTokenHeader = 'HLX-Edge-Metadata-Token'

export function isEdgeRequest(request: Request, token?: string) {
  const supplied = request.headers.get(edgeTokenHeader)
  if (!token || !supplied || supplied.length !== token.length) return false

  let mismatch = 0
  for (let index = 0; index < token.length; index++) {
    mismatch |= token.charCodeAt(index) ^ supplied.charCodeAt(index)
  }
  return mismatch === 0
}
