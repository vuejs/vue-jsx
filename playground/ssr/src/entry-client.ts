import { createVaporSSRApp, nextTick } from 'vue'
import App, { items, name, on } from './App'

const errors: string[] = []
const host = document.getElementById('app')!

// What the server sent, read before the client touches it. Hydration that goes wrong does
// not usually lose text — it leaves the server's nodes in place and puts a second copy
// beside them, so comparing the whole subtree is the check that actually catches it.
// Comment markers bound the ranges the server renders for a list or an array and carry no
// content, so compare the markup without them.
const content = (value: string) => value.replaceAll(/<!--[\s\S]*?-->/g, '')
const htmlOf = (id: string) => document.getElementById(id)?.innerHTML ?? '(missing)'
const esc = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

// The range the vnode server renderer writes around a component's slot children. Vapor's
// client steps over any range as one logical child (`locateUnitEnd`), so `child()` hands the
// block the range's open comment and the block takes the range over: it adopts what the
// range holds and drops what it did not take. The server's nodes being gone is therefore the
// signal that the range is claimed, and their survival is the signal that it is not — text
// alone cannot tell the two apart, since a block that missed the range reproduces it exactly.
const rangeOf = (html: string) => html.match(/<!--\[-->[\s\S]*?<!--\]-->/)?.[0] ?? ''

// One snapshot per row, keyed by id, taken before the client runs.
const serverRows = new Map(
  [...document.querySelectorAll<HTMLElement>('#app section, #app ul')].map((element) => [
    element.id,
    element.innerHTML,
  ]),
)

const app = createVaporSSRApp(App)
app.config.errorHandler = (error) => errors.push(String((error as Error)?.stack ?? error))
globalThis.window.addEventListener('error', (event) => errors.push(String(event.message)))
app.mount('#app')

// The row issue #89 is about: children handed to a component, which the server wrapped in a
// range the client had no way to claim. Text is the measure that survives updates: a block
// that missed the range leaves the server's text in place and writes a second copy beside
// it, so the section reads twice what it should.
function checkComponent() {
  const element = document.getElementById('component-children')
  const target = document.getElementById('component')
  if (!element || !target) return true

  const want = `a ${name.value} b`
  const got = element.textContent ?? ''
  const duplicated = got !== want

  target.dataset.ok = String(!duplicated)
  target.innerHTML = duplicated
    ? `component children: <b>duplicated</b> — the section reads <code>${esc(got)}</code> instead of <code>${esc(want)}</code>, so the block rendered beside the server's nodes instead of taking them over.`
    : `component children: <b>claimed</b> — the block took the server's <code>${esc(rangeOf(serverRows.get('component-children') ?? ''))}</code> over: it adopted the node the range held and dropped the rest.`
  return duplicated
}

let componentGap = checkComponent()

const cases = () => ({
  'text-run': `Welcome back, ${name.value}`,
  'text-first': `${name.value} is here`,
  conditional: on.value ? 'on' : 'off',
  'v-if': on.value ? '<span>on</span>' : '<span>off</span>',
  'and-element': on.value ? '<b>yes</b>' : '',
  list: items.value.map((item) => `<li>${item.id}</li>`).join(''),
  array: 'ab',
})

function check(label: string) {
  let passed = 0
  const rows = Object.entries(cases()).map(([id, want]) => {
    const got = content(htmlOf(id))
    const ok = got === want
    if (ok) passed++
    return `<tr class="${ok ? 'ok' : 'bad'}">
      <td>${id}</td>
      <td><code>${esc(want) || '(empty)'}</code></td>
      <td><code>${esc(got) || '(empty)'}</code></td>
      <td>${ok ? 'PASS' : 'FAIL'}</td>
    </tr>`
  })
  document.querySelector('#report tbody')!.innerHTML = rows.join('')

  const status = document.getElementById('status')!
  status.textContent = [
    `${label} — ${passed}/${rows.length} rows match`,
    `component children ${componentGap ? 'duplicated' : 'claimed'}`,
    errors.length ? `${errors.length} hydration error(s)` : '',
  ]
    .filter(Boolean)
    .join(' · ')
  status.dataset.ok = String(passed === rows.length && hydratedIntact && !componentGap)

  const log = document.getElementById('errors')!
  log.innerHTML = errors.length
    ? `<b>${errors.length} error(s)</b><br>${errors.map((e) => `<code>${esc(e)}</code>`).join('<br>')}`
    : ''
}

document.querySelectorAll<HTMLButtonElement>('[data-act]').forEach((button) => {
  button.addEventListener('click', async () => {
    switch (button.dataset.act) {
      case 'rename':
        name.value = name.value === 'Ann' ? 'Bob' : 'Ann'
        break
      case 'toggle':
        on.value = !on.value
        break
      case 'grow':
        items.value = items.value.length === 1 ? [{ id: 2 }, { id: 3 }] : [{ id: 1 }]
        break
    }
    await nextTick()
    componentGap = checkComponent()
    check(`after ${button.dataset.act}`)
  })
})

// One update cycle up front, so a PASS means the hydrated tree also survives a re-render.
await nextTick()

// Read right after hydration, before any update rewrites the tree on purpose.
const changed = [...serverRows].filter(([id, html]) => content(htmlOf(id)) !== content(html))
const hydratedIntact = changed.length === 0
const structure = document.getElementById('structure')!
structure.innerHTML = hydratedIntact
  ? 'every row kept its server markup — same nodes, nothing re-created'
  : `<b>a row changed during hydration</b><br>${changed
      .map(([id, html]) => `<code>${esc(id)}</code>: <code>${esc(html)}</code>`)
      .join('<br>')}`
structure.dataset.ok = String(hydratedIntact)

on.value = false
await nextTick()
on.value = true
await nextTick()
check('after hydration + one update')
