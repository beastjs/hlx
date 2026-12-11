export async function serveMediaEdge(
  request: Request,
  ctx: ExecutionContext,
  forward: (request: Request) => Promise<Response>,
  deliver: (response: Response, cacheHit: boolean) => Response = response => response,
) {
  const url = new URL(request.url)
  if (!url.pathname.startsWith('/v1/') && !url.pathname.startsWith('/media/')) {
    return new Response(null, { status: 404 })
  }

  const canCache = request.method === 'GET' && url.pathname.startsWith('/media/public/') &&
    !request.headers.has('Range') && !request.headers.has('Authorization')
  const cacheKey = new Request(`${url.origin}${url.pathname}`)
  if (canCache) {
    const cached = await caches.default.match(cacheKey)
    if (cached) return deliver(cached, true)
  }

  const response = await forward(request)
  if (canCache && response.ok && response.headers.get('Cache-Control')?.includes('s-maxage=60')) {
    const copy = new Response(response.clone().body, response)
    copy.headers.set('Cache-Control', 'public, max-age=60, must-revalidate')
    ctx.waitUntil(caches.default.put(cacheKey, copy))
  }
  return deliver(response, false)
}
