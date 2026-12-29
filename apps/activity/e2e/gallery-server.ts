import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, resolve, sep } from 'node:path'

const site = resolve(import.meta.dirname, '../../../.local/ui-gallery')
const types: Record<string, string> = {
  '.css': 'text/css',
  '.html': 'text/html',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}

export async function startGalleryServer() {
  const [entry, activityEntry] = await Promise.all(
    ['gallery.html', 'activity-gallery.html'].map(file =>
      readFile(resolve(site, file)).catch(error => {
        if (error.code !== 'ENOENT') throw error
        throw new Error('Build the gallery first: bun run gallery:build')
      }),
    ),
  )
  const server = createServer(async (request, response) => {
    try {
      const { pathname, searchParams } = new URL(request.url ?? '/', 'http://127.0.0.1')
      if (!pathname.startsWith('/api/')) {
        const path = resolve(site, `.${decodeURIComponent(pathname)}`)
        if (path.startsWith(`${site}${sep}`)) {
          const asset = await readFile(path).catch(error => {
            if (error.code === 'ENOENT' || error.code === 'EISDIR') return null
            throw error
          })
          if (asset) {
            response.writeHead(200, { 'Content-Type': types[extname(path)] ?? 'application/octet-stream' })
            response.end(asset)
            return
          }
        }
        if (request.headers['sec-fetch-dest'] === 'document') {
          response.writeHead(200, { 'Content-Type': 'text/html' })
          // A Discord launch query opens the real Activity instead of the gallery.
          response.end(searchParams.has('frame_id') ? activityEntry : entry)
          return
        }
      }
      response.writeHead(404).end('Not found')
    } catch {
      response.writeHead(500).end('Could not read gallery asset')
    }
  })
  const listening = once(server, 'listening')
  server.listen(0, '127.0.0.1')
  await listening
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Could not start the gallery server')
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close() {
      return new Promise<void>((done, reject) => {
        server.close(error => (error ? reject(error) : done()))
        server.closeAllConnections()
      })
    },
  }
}
