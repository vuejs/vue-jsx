// Runs the built client bundle against the prerendered HTML in happy-dom, the same way the
// browser would: hydrate `#app`, then read back what the page reports.
import { readFileSync, readdirSync } from 'node:fs'
import { Window } from 'happy-dom'

const root = new URL('./dist/', import.meta.url)
const shell = readFileSync(new URL('client/index.html', root), 'utf8')
const ssr = readFileSync(new URL('ssr.html', root), 'utf8')

const window = new Window({ url: 'http://localhost:5199/' })
window.document.write(shell)
window.document.getElementById('app').innerHTML = ssr

const globals = [
  'window',
  'document',
  'navigator',
  'location',
  'history',
  'Node',
  'Element',
  'HTMLElement',
  'SVGElement',
  'MathMLElement',
  'Text',
  'Comment',
  'DocumentFragment',
  'HTMLTemplateElement',
  'Event',
  'CustomEvent',
  'MouseEvent',
  'KeyboardEvent',
  'MutationObserver',
  'NodeFilter',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'queueMicrotask',
]
for (const key of globals) {
  if (!(key in globalThis) || key === 'window' || key === 'document') {
    Object.defineProperty(globalThis, key, { value: window[key], configurable: true })
  }
}
Object.defineProperty(globalThis, 'document', { value: window.document, configurable: true })
Object.defineProperty(globalThis, 'window', { value: window, configurable: true })

const asset = readdirSync(new URL('client/assets', root)).find((name) => name.endsWith('.js'))
const logs = []
for (const level of ['warn', 'error']) {
  const original = console[level]
  console[level] = (...args) => {
    logs.push(
      `[${level}] ${args.map((a) => (a instanceof Error ? a.message : String(a))).join(' ')}`,
    )
    original(...args)
  }
}

await import(new URL(`client/assets/${asset}`, root).href)
await new Promise((resolve) => setTimeout(resolve, 50))

const status = window.document.getElementById('status')
const structure = window.document.getElementById('structure')
const component = window.document.getElementById('component')
const rows = [...window.document.querySelectorAll('#report tbody tr')].map((row) => ({
  id: row.children[0].textContent,
  want: row.children[1].textContent,
  got: row.children[2].textContent,
  verdict: row.children[3].textContent,
}))

console.log('asset:', asset)
console.log('status:', status.textContent, '| ok =', status.dataset.ok)
console.log('structure:', structure.textContent, '| ok =', structure.dataset.ok)
console.log('component:', component.textContent, '| ok =', component.dataset.ok)
for (const row of rows) console.log(` ${row.verdict} ${row.id}: want ${row.want} got ${row.got}`)

// Press the update buttons the page offers, so a PASS above is not just "nothing moved".
for (const act of ['grow', 'rename', 'toggle']) {
  window.document.querySelector(`[data-act="${act}"]`).click()
  await new Promise((resolve) => setTimeout(resolve, 20))
  console.log(
    `after ${act}:`,
    window.document.getElementById('status').textContent,
    '| ok =',
    window.document.getElementById('status').dataset.ok,
  )
}
console.log('list after grow:', window.document.getElementById('list').innerHTML)
console.log('console output:')
for (const line of logs) console.log(' ', line)
console.log('hydrated html:', window.document.getElementById('app').innerHTML)
process.exit(0)
