// @vitest-environment happy-dom
//
// Smoke tests for the compiler → runtime contract. Upstream vapor changes its runtime
// protocol often (createIf selectors, component props factories, slot props, ...), so a
// handful of real compiled JSX snippets mounted against the installed `vue` runtime catch
// a compiler output that no longer matches it. Hydration and edge cases live in the other
// specs; these only assert mount + update.

import { expect, test } from 'vite-plus/test'
import * as Vue from 'vue'
import { transform } from '../../compiler/index.js'
import * as props from '../src/props'
import * as ssr from '../src/ssr'
import * as vapor from '../src/vapor'
import * as vdom from '../src/vdom'

const modules: Record<string, any> = {
  vue: Vue,
  '/vue-jsx/props': props,
  '/vue-jsx/ssr': ssr,
  '/vue-jsx/vapor': vapor,
  '/vue-jsx/vdom': vdom,
}

function evaluate(code: string): Record<string, any> {
  let body = code.replaceAll(
    /^import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]\s*;?$/gm,
    (_, spec: string, source: string) => {
      const named = /\{([\s\S]*)\}/.exec(spec)
      const fields = named![1]
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => {
          const [imported, local] = part.split(/\s+as\s+/)
          return `${imported}: ${local ?? imported}`
        })
      return `const { ${fields.join(', ')} } = __modules[${JSON.stringify(source)}]`
    },
  )
  body = body.replaceAll(
    /^export\s+(const|let|var|function|class)\s+(\w+)/gm,
    (_, kind, name) => `${kind} ${name}`,
  )
  body = body.replace(/^export\s+default\s+/m, '__exports.default = ')
  body += `\n__exports.state = state`
  const exports: Record<string, any> = {}
  // oxlint-disable-next-line typescript/no-implied-eval
  new Function('__modules', '__exports', body)(modules, exports)
  return exports
}

async function mount(source: string) {
  const result = transform(source, { filename: 'index.jsx', vapor: true })
  if (result.errors.length) {
    throw new Error(result.errors.map((error) => error.message).join('\n'))
  }
  const mod = evaluate(result.code)
  const container = document.createElement('div')
  const app = Vue.createVaporApp(mod.default)
  app.mount(container)
  await Vue.nextTick()
  return { container, mod, app }
}

const stripComments = (html: string) => html.replaceAll(/<!--[\s\S]*?-->/g, '')

const PREFIX = `import { ref } from 'vue'
import { defineVaporComponent } from '/vue-jsx/vapor'
export const state = {
  count: ref(0),
  name: ref('Ann'),
  on: ref(true),
  list: ref(['a', 'b']),
  items: ref([{ id: 1, text: 'a' }, { id: 2, text: 'b' }]),
  extra: ref({ size: 's' }),
  picked: ref(''),
}
`

test.each([false, true])(
  'keeps user bindings distinct from JSX helpers (optimize: %s)',
  (optimize) => {
    const { code, errors } = transform(
      `const _createVNode = 'user'
     const _createVNode$1 = 'suffix'
     const state = { _createVNode, _createVNode$1 }
     export default function render(_openBlock, _createElementBlock, _normalizeVNode) {
       return <div id={_createVNode} title={_createElementBlock}>{_normalizeVNode}</div>
     }`,
      { filename: 'index.jsx', optimize },
    )
    expect(errors).toEqual([])
    const mod = evaluate(code)
    const node = mod.default(null, 'title', 'body')
    expect(node.type).toBe('div')
    expect(node.props).toMatchObject({ id: 'user', title: 'title' })
    expect(node.children[0].children).toBe('body')
    expect(mod.state).toEqual({ _createVNode: 'user', _createVNode$1: 'suffix' })
  },
)

test.each([false, true])('writes v-model to the original binding (optimize: %s)', (optimize) => {
  const { code, errors } = transform(
    `const Field = () => null
     let $event = 'initial'
     const $event$1 = { initial: 0 }
     const _cache = { value: 1 }
     const state = { read: () => $event, values: $event$1, cache: _cache }
     export default () => <Field v-model={$event} v-model:count={$event$1[$event]} v-model:other={_cache.value} />`,
    { filename: 'index.jsx', optimize },
  )
  expect(errors).toEqual([])
  const mod = evaluate(code)
  const { props } = mod.default()
  props['onUpdate:count'](42)
  props['onUpdate:modelValue']('updated')
  expect(mod.state.values).toEqual({ initial: 42 })
  expect(mod.state.read()).toBe('updated')
  props['onUpdate:other'](2)
  expect(mod.state.cache.value).toBe(2)
})

test('does not capture a free helper name across JSX roots', () => {
  const { code, errors } = transform(
    `const state = { before: typeof _createVNode }
     const first = <span />
     export default () => <div>{first}</div>`,
    { filename: 'index.jsx', optimize: false },
  )
  expect(errors).toEqual([])
  const mod = evaluate(code)
  expect(mod.state.before).toBe('undefined')
  expect(mod.default().children[0].type).toBe('span')
})

test('keeps Vapor template and model helpers distinct from user bindings', async () => {
  const { container, mod, app } = await mount(
    `${PREFIX}const _template = 'field'
     const _value = state.name
     export default function App() {
       const _applyTextModel = _template
       return <input id={_applyTextModel} v-model={_value.value} />
     }`,
  )
  try {
    const input = container.querySelector<HTMLInputElement>('#field')!
    expect(input.value).toBe('Ann')
    input.value = 'Bob'
    input.dispatchEvent(new Event('input'))
    await Vue.nextTick()
    expect(mod.state.name.value).toBe('Bob')
  } finally {
    app.unmount()
  }
})

test('updates text, attributes and event handlers', async () => {
  const { container, app } = await mount(
    `${PREFIX}export default function App() {
  return <button class={state.count.value % 2 ? 'odd' : 'even'} onClick={() => state.count.value++}>
    {state.count.value}
  </button>
}`,
  )
  const button = container.querySelector('button')!
  expect(button.textContent).toBe('0')
  expect(button.className).toBe('even')
  button.click()
  await Vue.nextTick()
  expect(button.textContent).toBe('1')
  expect(button.className).toBe('odd')
  app.unmount()
})

test('switches v-if / v-else-if / v-else branches', async () => {
  const { container, mod, app } = await mount(
    `${PREFIX}export default function App() {
  return <div>
    <p v-if={state.count.value === 0}>zero</p>
    <p v-else-if={state.count.value === 1}>one</p>
    <p v-else>many</p>
  </div>
}`,
  )
  const text = () => container.querySelector('p')!.textContent
  expect(text()).toBe('zero')
  mod.state.count.value = 1
  await Vue.nextTick()
  expect(text()).toBe('one')
  mod.state.count.value = 2
  await Vue.nextTick()
  expect(text()).toBe('many')
  mod.state.count.value = 0
  await Vue.nextTick()
  expect(text()).toBe('zero')
  app.unmount()
})

test('updates ternary element and text branches', async () => {
  const { container, mod, app } = await mount(
    `${PREFIX}export default function App() {
  return <div>{state.on.value ? <b>on</b> : <i>off</i>}{state.on.value ? ' yes' : ' no'}</div>
}`,
  )
  expect(stripComments(container.innerHTML)).toBe('<div><b>on</b> yes</div>')
  mod.state.on.value = false
  await Vue.nextTick()
  expect(stripComments(container.innerHTML)).toBe('<div><i>off</i> no</div>')
  mod.state.on.value = true
  await Vue.nextTick()
  expect(stripComments(container.innerHTML)).toBe('<div><b>on</b> yes</div>')
  app.unmount()
})

test('updates a keyed v-for list', async () => {
  const { container, mod, app } = await mount(
    `${PREFIX}export default function App() {
  return <ul><li v-for={item in state.items.value} key={item.id}>{item.text}</li></ul>
}`,
  )
  const html = () => stripComments(container.innerHTML)
  expect(html()).toBe('<ul><li>a</li><li>b</li></ul>')
  mod.state.items.value = [
    { id: 2, text: 'B' },
    { id: 3, text: 'C' },
  ]
  await Vue.nextTick()
  expect(html()).toBe('<ul><li>B</li><li>C</li></ul>')
  app.unmount()
})

test.each([false, true])('updates spread children between siblings (vapor: %s)', async (vapor) => {
  const result = transform(
    `${PREFIX}export default function App() {
  return <section><b>start</b>{...state.list.value}<i>end</i></section>
}`,
    { filename: 'App.vue', vapor },
  )
  expect(result.errors).toEqual([])
  const mod = evaluate(result.code)
  const container = document.createElement('div')
  const app = vapor ? Vue.createVaporApp(mod.default) : Vue.createApp(mod.default)
  app.mount(container)
  const html = () => stripComments(container.innerHTML)
  expect(html()).toBe('<section><b>start</b>ab<i>end</i></section>')
  mod.state.list.value = []
  await Vue.nextTick()
  expect(html()).toBe('<section><b>start</b><i>end</i></section>')
  mod.state.list.value = ['c']
  await Vue.nextTick()
  expect(html()).toBe('<section><b>start</b>c<i>end</i></section>')
  app.unmount()
})

test('keeps callback parameters distinct from loop aliases in spread children', async () => {
  const { container, app } = await mount(
    `${PREFIX}export default function App() {
  return <div v-for={item in state.items.value}>
    {item.text}:{...state.list.value.map(item => item.toUpperCase())}
  </div>
}`,
  )
  expect(container.textContent).toBe('a:ABb:AB')
  app.unmount()
})

test('passes dynamic and spread props to a component', async () => {
  const { container, mod, app } = await mount(
    `${PREFIX}const Box = defineVaporComponent(
  (props) => <div class="box" data-x={props.size}>{props.label}</div>,
  { props: ['label', 'size'] },
)
export default function App() {
  return <section><Box label={state.name.value} {...state.extra.value} /></section>
}`,
  )
  expect(container.innerHTML).toBe('<section><div class="box" data-x="s">Ann</div></section>')
  mod.state.name.value = 'Bob'
  mod.state.extra.value = { size: 'm' }
  await Vue.nextTick()
  expect(container.innerHTML).toBe('<section><div class="box" data-x="m">Bob</div></section>')
  app.unmount()
})

test('renders default and named component slots', async () => {
  const { container, mod, app } = await mount(
    `${PREFIX}const Layout = defineVaporComponent((_props, ctx) => (
  <div class="layout">
    <header>{ctx.slots.header?.()}</header>
    <main>{ctx.slots.default?.()}</main>
  </div>
))
export default function App() {
  return (
    <Layout v-slots={{ header: () => <b>H</b>, default: () => <i>{state.name.value}</i> }} />
  )
}`,
  )
  expect(container.innerHTML).toBe(
    '<div class="layout"><header><b>H</b></header><main><i>Ann</i></main></div>',
  )
  mod.state.name.value = 'Bob'
  await Vue.nextTick()
  expect(container.innerHTML).toBe(
    '<div class="layout"><header><b>H</b></header><main><i>Bob</i></main></div>',
  )
  app.unmount()
})

test('passes a plain value child through a dynamic slot', async () => {
  const { container, mod, app } = await mount(
    `${PREFIX}const Box = defineVaporComponent((_props, ctx) => (
  <div class="box">{ctx.slots.default?.()}</div>
))
export default function App() {
  return <section><Box>{state.name.value}</Box></section>
}`,
  )
  expect(container.innerHTML).toBe('<section><div class="box">Ann</div></section>')
  mod.state.name.value = 'Bob'
  await Vue.nextTick()
  expect(container.innerHTML).toBe('<section><div class="box">Bob</div></section>')
  app.unmount()
})

test('delivers component events and fallthrough attrs', async () => {
  const { container, mod, app } = await mount(
    `${PREFIX}const Child = defineVaporComponent(
  (props, ctx) => (
    <button onClick={() => ctx.emit('pick', props.label)}>{props.label}</button>
  ),
  { props: ['label'], emits: ['pick'], inheritAttrs: true },
)
export default function App() {
  return (
    <section>
      <Child
        class="extra"
        label={state.name.value}
        onPick={(value) => (state.picked.value = value)}
      />
      <p>{state.picked.value}</p>
    </section>
  )
}`,
  )
  const button = container.querySelector('button')!
  expect(button.className).toBe('extra')
  expect(button.textContent).toBe('Ann')
  expect(container.querySelector('p')!.textContent).toBe('')
  mod.state.name.value = 'Bob'
  await Vue.nextTick()
  button.click()
  await Vue.nextTick()
  expect(container.querySelector('p')!.textContent).toBe('Bob')
  app.unmount()
})
