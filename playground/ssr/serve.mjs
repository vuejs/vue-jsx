// A static server for the prerendered page, so `dist/client/index.html` can be opened
// with the server's markup already in it.
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'dist/client')
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.ico': 'image/x-icon',
}

createServer(async (request, response) => {
  const url = new URL(request.url, 'http://localhost')
  let file = path.join(root, url.pathname === '/' ? 'index.html' : url.pathname)
  try {
    if ((await stat(file)).isDirectory()) file = path.join(file, 'index.html')
    response.writeHead(200, {
      'content-type': types[path.extname(file)] ?? 'application/octet-stream',
    })
    createReadStream(file).pipe(response)
  } catch {
    response.writeHead(404).end('not found')
  }
}).listen(5199, () => console.log('http://localhost:5199'))
