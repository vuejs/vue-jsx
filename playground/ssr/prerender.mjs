// Render the component with the server build and put the markup into the client's
// index.html, so the browser receives a page that was really rendered on the server.
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(fileURLToPath(import.meta.url))
const indexFile = path.join(root, 'dist/client/index.html')
const template = await readFile(indexFile, 'utf8')
const { render } = await import(path.join(root, 'dist/server/entry-server.js'))

const html = await render()
await writeFile(
  indexFile,
  template.replace('<!--app-html-->', () => html),
)
await writeFile(path.join(root, 'dist/ssr.html'), html)
console.log('server rendered:\n' + html)
