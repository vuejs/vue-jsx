// @vitest-environment happy-dom
//
// End-to-end hydration matrix: compile real JSX with the native compiler, render the vdom
// SSR output, hydrate with the vapor client output, then apply state updates and compare
// the hydrated DOM with a fresh client mount. Comments are stripped before comparing so
// dev-only anchors and range markers do not matter, but any missing/duplicated node does.

import { expect, test, vi } from 'vite-plus/test'
import * as Vue from 'vue'
import { renderToString } from 'vue/server-renderer'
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

function compile(source: string, options: { ssr?: boolean; vapor?: boolean }): string {
  const result = transform(source, { filename: 'index.jsx', ...options })
  if (result.errors.length) {
    throw new Error(result.errors.map((error) => error.message).join('\n'))
  }
  return result.code
}

function importToConst(spec: string, source: string): string {
  const module = modules[source]
  if (!module) throw new Error(`Unknown module ${source}`)
  const statements: string[] = []
  let rest = spec.trim()
  const named = /\{([\s\S]*)\}/.exec(rest)
  if (named) {
    const fields = named[1]
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const [imported, local] = part.split(/\s+as\s+/)
        return `${imported}: ${local ?? imported}`
      })
    statements.push(`const { ${fields.join(', ')} } = __modules[${JSON.stringify(source)}]`)
    rest = rest.replace(named[0], '').trim()
  }
  const namespace = /^\*\s+as\s+(\w+)$/.exec(rest)
  if (namespace) {
    statements.push(`const ${namespace[1]} = __modules[${JSON.stringify(source)}]`)
    rest = ''
  }
  rest = rest.replaceAll(/^,\s*|,\s*$/g, '').trim()
  if (rest) {
    statements.push(
      `const ${rest} = __modules[${JSON.stringify(source)}].default ?? __modules[${JSON.stringify(source)}]`,
    )
  }
  return statements.join('\n')
}

function evaluate(code: string): Record<string, any> {
  let body = code.replaceAll(
    /^import\s+([\s\S]*?)\s+from\s+['"]([^'"]+)['"]\s*;?$/gm,
    (_, spec: string, source: string) => importToConst(spec, source),
  )
  body = body.replaceAll(/^import\s+['"][^'"]+['"]\s*;?$/gm, '')
  const named: string[] = []
  body = body.replaceAll(/^export\s+(const|let|var|function|class)\s+(\w+)/gm, (_, kind, name) => {
    named.push(name)
    return `${kind} ${name}`
  })
  const defaultFunction = /^export\s+default\s+function\s+(\w+)/m.exec(body)
  if (defaultFunction) {
    const name = defaultFunction[1]
    body = body.replace(/^export\s+default\s+function\s+/m, 'function ')
    body += `\n__exports.default = ${name}`
  } else {
    body = body.replace(/^export\s+default\s+/m, '__exports.default = ')
  }
  body += `\n${named.map((name) => `__exports.${name} = ${name}`).join('\n')}`
  const exports: Record<string, any> = {}
  // oxlint-disable-next-line typescript/no-implied-eval
  new Function('__modules', '__exports', body)(modules, exports)
  return exports
}

const stripComments = (html: string) => html.replaceAll(/<!--[\s\S]*?-->/g, '')

interface Case {
  name: string
  source: string
  updates?: Array<(state: any) => void>
}

const SOURCE_PREFIX = `import { Fragment, ref } from 'vue'
import { defineVaporComponent } from '/vue-jsx/vapor'
export const state = {
  name: ref('Ann'),
  on: ref(true),
  list: ref(['a', 'b']),
  items: ref([{ id: 1, text: 'a' }, { id: 2, text: 'b' }]),
  empty: ref([]),
  props: ref({ class: 'c', 'data-x': '1' }),
  show: ref(true),
  text: ref('raw'),
  html: ref('<b>hi</b>'),
}
`

function wrap(body: string, extra = ''): string {
  return `${SOURCE_PREFIX}${extra}export default function App() {\n  return ${body}\n}\n`
}

const cases: Case[] = [
  // Elements and text runs
  { name: 'static element', source: wrap(`<div>hello</div>`) },
  {
    name: 'dynamic text child',
    source: wrap(`<div>{state.name.value}</div>`),
    updates: [(state) => (state.name.value = 'Bob')],
  },
  {
    name: 'mixed static and dynamic text',
    source: wrap(`<div>Hello {state.name.value}!</div>`),
    updates: [(state) => (state.name.value = 'Bob')],
  },
  {
    name: 'adjacent dynamic text values',
    source: wrap(`<div>{state.name.value} {state.name.value}</div>`),
    updates: [(state) => (state.name.value = 'Bob')],
  },
  {
    name: 'dynamic text before element',
    source: wrap(`<div>{state.name.value}<b>x</b></div>`),
    updates: [(state) => (state.name.value = 'Bob')],
  },
  {
    name: 'dynamic text after element',
    source: wrap(`<div><b>x</b>{state.name.value}</div>`),
    updates: [(state) => (state.name.value = 'Bob')],
  },
  {
    name: 'dynamic text between elements',
    source: wrap(`<div><b>x</b>{state.name.value}<i>y</i></div>`),
    updates: [(state) => (state.name.value = 'Bob')],
  },
  {
    name: 'text run with multiple values around element',
    source: wrap(`<div>a{state.name.value}<b>x</b>{state.list.value.length}b</div>`),
    updates: [(state) => (state.name.value = 'Bob'), (state) => (state.list.value = ['x'])],
  },
  {
    name: 'multiline jsx with whitespace',
    source: wrap(`<div>\n      <b>a</b>\n      {state.name.value}\n      <i>b</i>\n    </div>`),
    updates: [(state) => (state.name.value = 'Bob')],
  },
  {
    name: 'jsx comment between siblings',
    source: wrap(`<div><b>a</b>{/* comment */}<i>b</i></div>`),
  },
  {
    name: 'empty text expressions among text',
    source: wrap(`<div>a{null}{false}{''}b</div>`),
  },
  {
    name: 'number and boolean dynamic values',
    source: wrap(`<div>{state.list.value.length}{state.on.value}</div>`),
    updates: [(state) => (state.on.value = false), (state) => (state.list.value = ['x', 'y', 'z'])],
  },
  {
    name: 'dynamic class and data attributes',
    source: wrap(
      `<div class={state.name.value} data-x={state.name.value}><span>{state.name.value}</span></div>`,
    ),
    updates: [(state) => (state.name.value = 'Bob')],
  },
  {
    name: 'dynamic class array',
    source: wrap(`<div class={[state.name.value, state.on.value && 'on']}>x</div>`),
    updates: [(state) => (state.on.value = false)],
  },
  {
    name: 'dynamic style object',
    source: wrap(`<div style={{ color: state.name.value }}>x</div>`),
    updates: [(state) => (state.name.value = 'red')],
  },
  {
    name: 'spread props',
    source: wrap(`<div {...state.props.value}>x</div>`),
    updates: [(state) => (state.props.value = { class: 'd', 'data-x': '2' })],
  },
  {
    name: 'html entities in static text',
    source: wrap(`<div>&amp; &lt; &gt;</div>`),
  },
  {
    name: 'nested elements with dynamic text',
    source: wrap(`<section><div><span>{state.name.value}</span></div></section>`),
    updates: [(state) => (state.name.value = 'Bob')],
  },

  // Conditionals
  {
    name: 'conditional with logical and',
    source: wrap(`<div>{state.on.value && <b>x</b>}</div>`),
    updates: [(state) => (state.on.value = false), (state) => (state.on.value = true)],
  },
  {
    name: 'conditional with ternary',
    source: wrap(`<div>{state.on.value ? <b>x</b> : <i>y</i>}</div>`),
    updates: [(state) => (state.on.value = false), (state) => (state.on.value = true)],
  },
  {
    name: 'conditional returning null',
    source: wrap(`<div>{state.on.value ? <b>x</b> : null}</div>`),
    updates: [(state) => (state.on.value = false), (state) => (state.on.value = true)],
  },
  {
    name: 'conditional text branches',
    source: wrap(`<div>{state.on.value ? 'yes' : 'no'}</div>`),
    updates: [(state) => (state.on.value = false), (state) => (state.on.value = true)],
  },
  {
    name: 'v-if directive with sibling',
    source: wrap(`<div><b v-if={state.on.value}>x</b><i>y</i></div>`),
    updates: [(state) => (state.on.value = false), (state) => (state.on.value = true)],
  },
  {
    name: 'v-if and v-else',
    source: wrap(`<div><b v-if={state.on.value}>x</b><i v-else>y</i></div>`),
    updates: [(state) => (state.on.value = false), (state) => (state.on.value = true)],
  },
  {
    name: 'nested conditional',
    source: wrap(
      `<div>{state.on.value ? (state.list.value.length ? <b>x</b> : <i>y</i>) : null}</div>`,
    ),
    updates: [
      (state) => (state.list.value = []),
      (state) => (state.on.value = false),
      (state) => (state.on.value = true),
    ],
  },
  {
    name: 'conditional with siblings before and after',
    source: wrap(`<div><u>a</u>{state.on.value ? <b>x</b> : <i>y</i>}<p>z</p></div>`),
    updates: [(state) => (state.on.value = false)],
  },
  {
    name: 'conditional block inside text run',
    source: wrap(`<div>a{state.on.value && <b>x</b>}b</div>`),
    updates: [(state) => (state.on.value = false), (state) => (state.on.value = true)],
  },
  {
    name: 'conditional with list inside',
    source: wrap(
      `<div>{state.on.value ? state.list.value.map((item) => <b>{item}</b>) : <i>none</i>}</div>`,
    ),
    updates: [(state) => (state.on.value = false), (state) => (state.on.value = true)],
  },

  // Lists
  {
    name: 'mapped list',
    source: wrap(`<div>{state.list.value.map((item) => <b>{item}</b>)}</div>`),
    updates: [(state) => (state.list.value = ['x', 'y', 'z'])],
  },
  {
    name: 'mapped list among static siblings',
    source: wrap(`<div><u>a</u>{state.list.value.map((item) => <b>{item}</b>)}<i>z</i></div>`),
    updates: [(state) => (state.list.value = ['x', 'y'])],
  },
  {
    name: 'mapped list of text values',
    source: wrap(`<div>{state.list.value.map((item) => item)}</div>`),
    updates: [(state) => (state.list.value = ['x', 'y', 'z'])],
  },
  {
    name: 'mapped list of fragments',
    source: wrap(
      `<section>{state.list.value.map((item) => <Fragment><b>{item}</b><i>{item}</i></Fragment>)}</section>`,
    ),
    updates: [(state) => (state.list.value = ['x', 'y'])],
  },
  {
    name: 'mapped list of fragments among siblings',
    source: wrap(
      `<section><u>a</u>{state.list.value.map((item) => <Fragment><b>{item}</b><i>{item}</i></Fragment>)}<p>z</p></section>`,
    ),
    updates: [(state) => (state.list.value = ['x', 'y'])],
  },
  {
    name: 'v-for directive',
    source: wrap(`<ul><li v-for={item in state.list.value}>{item}</li></ul>`),
    updates: [(state) => (state.list.value = ['x', 'y', 'z'])],
  },
  {
    name: 'keyed v-for directive',
    source: wrap(`<ul><li v-for={item in state.items.value} key={item.id}>{item.text}</li></ul>`),
    updates: [
      (state) =>
        (state.items.value = [
          { id: 1, text: 'x' },
          { id: 3, text: 'z' },
        ]),
    ],
  },
  {
    name: 'mapped list with conditional inside',
    source: wrap(
      `<div>{state.list.value.map((item) => (item === 'a' ? <b>{item}</b> : <i>{item}</i>))}</div>`,
    ),
    updates: [(state) => (state.list.value = ['b', 'a', 'c'])],
  },
  {
    name: 'list growing from empty',
    source: wrap(`<div>{state.empty.value.map((item) => <b>{item}</b>)}</div>`),
    updates: [(state) => (state.empty.value = ['x', 'y']), (state) => (state.empty.value = [])],
  },
  {
    name: 'list inside conditional',
    source: wrap(
      `<div>{state.on.value ? <ul><li v-for={item in state.list.value}>{item}</li></ul> : null}</div>`,
    ),
    updates: [(state) => (state.list.value = ['x', 'y']), (state) => (state.on.value = false)],
  },

  {
    name: 'root level dynamic text',
    source: wrap(`<Fragment>{state.name.value}</Fragment>`),
    updates: [(state) => (state.name.value = 'Bob')],
  },
  {
    name: 'root level conditional element',
    source: wrap(`<Fragment>{state.on.value ? <b>x</b> : <i>y</i>}</Fragment>`),
    updates: [(state) => (state.on.value = false), (state) => (state.on.value = true)],
  },
  {
    name: 'root level component',
    source: wrap(
      `<Box><b>{state.name.value}</b></Box>`,
      `const Box = defineVaporComponent((props, ctx) => <div class="box">{ctx.slots.default?.()}</div>)\n`,
    ),
    updates: [(state) => (state.name.value = 'Bob')],
  },
  {
    name: 'dynamic text toggling to element',
    source: wrap(`<div>{state.on.value ? 'text' : <b>x</b>}</div>`),
    updates: [(state) => (state.on.value = false), (state) => (state.on.value = true)],
  },
  {
    name: 'dynamic element toggling to text',
    source: wrap(`<div>{state.on.value ? <b>x</b> : 'text'}</div>`),
    updates: [(state) => (state.on.value = false), (state) => (state.on.value = true)],
  },
  {
    name: 'root dynamic text toggling to element',
    source: wrap(`<Fragment>{state.on.value ? 'text' : <b>x</b>}</Fragment>`),
    updates: [(state) => (state.on.value = false), (state) => (state.on.value = true)],
  },
  {
    name: 'component slot toggling value and block',
    source: wrap(
      `<section><Box>{state.on.value ? <b>x</b> : 'text'}</Box></section>`,
      `const Box = defineVaporComponent((props, ctx) => <div class="box">{ctx.slots.default?.()}</div>)\n`,
    ),
    updates: [(state) => (state.on.value = false), (state) => (state.on.value = true)],
  },
  {
    name: 'keyed v-for reorder and remove',
    source: wrap(`<ul><li v-for={item in state.items.value} key={item.id}>{item.text}</li></ul>`),
    updates: [
      (state) =>
        (state.items.value = [
          { id: 2, text: 'b' },
          { id: 1, text: 'a' },
        ]),
      (state) => (state.items.value = [{ id: 2, text: 'b' }]),
    ],
  },
  {
    name: 'fragment with component child',
    source: wrap(
      `<section><Fragment><b>x</b><Box>{state.name.value}</Box></Fragment></section>`,
      `const Box = defineVaporComponent((props, ctx) => <div class="box">{ctx.slots.default?.()}</div>)\n`,
    ),
    updates: [(state) => (state.name.value = 'Bob')],
  },
  {
    name: 'v-show initial false',
    source: wrap(`<div v-show={state.on.value}>x</div>`),
    updates: [(state) => (state.on.value = false), (state) => (state.on.value = true)],
  },
  {
    name: 'text run around component',
    source: wrap(
      `<section>before <Box>{state.name.value}</Box> after</section>`,
      `const Box = defineVaporComponent((props, ctx) => <div class="box">{ctx.slots.default?.()}</div>)\n`,
    ),
    updates: [(state) => (state.name.value = 'Bob')],
  },
  {
    name: 'list of components with plain values',
    source: wrap(
      `<section><Box v-for={item in state.list.value}>{item}</Box></section>`,
      `const Box = defineVaporComponent((props, ctx) => <div class="box">{ctx.slots.default?.()}</div>)\n`,
    ),
    updates: [(state) => (state.list.value = ['x', 'y', 'z'])],
  },

  // Fragments
  {
    name: 'fragment with static children',
    source: wrap(`<section><Fragment><b>x</b><i>y</i></Fragment></section>`),
  },
  {
    name: 'fragment with dynamic children',
    source: wrap(`<section><Fragment><b>{state.name.value}</b><i>y</i></Fragment></section>`),
    updates: [(state) => (state.name.value = 'Bob')],
  },
  {
    name: 'fragment with sibling after',
    source: wrap(`<section><Fragment><b>x</b><i>y</i></Fragment><p>z</p></section>`),
  },
  {
    name: 'root level fragment',
    source: wrap(`<Fragment><b>x</b><i>y</i></Fragment>`),
  },
  {
    name: 'inline shorthand fragment',
    source: wrap(`<section><><b>x</b><i>y</i></></section>`),
  },
  {
    name: 'inline shorthand fragment with dynamic children',
    source: wrap(`<section><><b>{state.name.value}</b><i>y</i></></section>`),
    updates: [(state) => (state.name.value = 'Bob')],
  },
  {
    name: 'nested fragments',
    source: wrap(
      `<section><Fragment><Fragment><b>x</b><i>y</i></Fragment><p>z</p></Fragment></section>`,
    ),
  },
  {
    name: 'fragment with text run',
    source: wrap(
      `<section><Fragment><b>x</b>{state.name.value} {state.list.value.length}<i>y</i></Fragment></section>`,
    ),
    updates: [(state) => (state.name.value = 'Bob')],
  },
  {
    name: 'fragment with conditional child',
    source: wrap(
      `<section><Fragment><b>x</b>{state.on.value ? <i>y</i> : <u>z</u>}</Fragment></section>`,
    ),
    updates: [(state) => (state.on.value = false)],
  },
  {
    name: 'fragment with list child',
    source: wrap(
      `<section><Fragment><b>x</b>{state.list.value.map((item) => <i>{item}</i>)}</Fragment></section>`,
    ),
    updates: [(state) => (state.list.value = ['x', 'y'])],
  },
  {
    name: 'sibling fragments',
    source: wrap(
      `<section><Fragment><b>x</b><i>y</i></Fragment><Fragment><u>u</u><p>v</p></Fragment></section>`,
    ),
  },
  {
    name: 'fragment with null child',
    source: wrap(`<section><Fragment>{null}</Fragment><p>z</p></section>`),
  },

  {
    name: 'fragment after a text run',
    source: wrap(`<section>{state.name.value}<Fragment>{state.name.value}</Fragment></section>`),
    updates: [(state) => (state.name.value = 'Bob')],
  },
  {
    name: 'fragment between static text siblings',
    source: wrap(`<section>head <Fragment>{state.name.value}</Fragment> tail</section>`),
    updates: [(state) => (state.name.value = 'Bob')],
  },
  {
    name: 'fragment before a text run',
    source: wrap(`<section><Fragment>{state.name.value}</Fragment>{state.name.value}</section>`),
    updates: [(state) => (state.name.value = 'Bob')],
  },
  {
    name: 'sibling fragments holding text',
    source: wrap(
      `<section><Fragment>{state.name.value}</Fragment><Fragment>{state.name.value}</Fragment></section>`,
    ),
    updates: [(state) => (state.name.value = 'Bob')],
  },
  {
    name: 'element fragment inside a text run',
    source: wrap(
      `<section>{state.name.value}<Fragment><b>x</b></Fragment>{state.name.value}</section>`,
    ),
    updates: [(state) => (state.name.value = 'Bob')],
  },
  {
    name: 'component wrapping a fragment text child',
    source: wrap(
      `<Box><Fragment>{state.name.value}</Fragment></Box>`,
      `const Box = defineVaporComponent((props, ctx) => <div class="box">{ctx.slots.default?.()}</div>)\n`,
    ),
    updates: [(state) => (state.name.value = 'Bob')],
  },
  {
    name: 'conditional fragment followed by text',
    source: wrap(
      `<section>{state.on.value ? <Fragment><b>x</b></Fragment> : null}{state.name.value}</section>`,
    ),
    updates: [(state) => (state.on.value = false), (state) => (state.on.value = true)],
  },
  {
    name: 'text followed by a conditional fragment',
    source: wrap(
      `<section>{state.name.value}{state.on.value ? <Fragment><b>x</b></Fragment> : null}</section>`,
    ),
    updates: [(state) => (state.on.value = false), (state) => (state.on.value = true)],
  },

  // Components and slots
  {
    name: 'component with static child',
    source: wrap(
      `<section><Box><b>x</b></Box></section>`,
      `const Box = defineVaporComponent((props, ctx) => <div class="box">{ctx.slots.default?.()}</div>)\n`,
    ),
  },
  {
    name: 'component with dynamic child',
    source: wrap(
      `<section><Box><b>{state.name.value}</b></Box></section>`,
      `const Box = defineVaporComponent((props, ctx) => <div class="box">{ctx.slots.default?.()}</div>)\n`,
    ),
    updates: [(state) => (state.name.value = 'Bob')],
  },
  {
    name: 'component with plain value child',
    source: wrap(
      `<section><Box>{state.name.value}</Box></section>`,
      `const Box = defineVaporComponent((props, ctx) => <div class="box">{ctx.slots.default?.()}</div>)\n`,
    ),
    updates: [(state) => (state.name.value = 'Bob')],
  },
  {
    name: 'component with number child',
    source: wrap(
      `<section><Box>{state.list.value.length}</Box></section>`,
      `const Box = defineVaporComponent((props, ctx) => <div class="box">{ctx.slots.default?.()}</div>)\n`,
    ),
    updates: [(state) => (state.list.value = ['x'])],
  },
  {
    name: 'component with multi-root slot',
    source: wrap(
      `<section><Box><b>x</b><i>y</i></Box></section>`,
      `const Box = defineVaporComponent((props, ctx) => <div class="box">{ctx.slots.default?.()}</div>)\n`,
    ),
  },
  {
    name: 'component with fragment slot',
    source: wrap(
      `<section><Box><Fragment><b>x</b><i>y</i></Fragment></Box></section>`,
      `const Box = defineVaporComponent((props, ctx) => <div class="box">{ctx.slots.default?.()}</div>)\n`,
    ),
  },
  {
    name: 'component with named slots',
    source: wrap(
      `<section><Layout v-slots={{ header: () => <b>H</b>, default: () => <i>D</i> }} /></section>`,
      `const Layout = defineVaporComponent((props, ctx) => <div class="layout"><header>{ctx.slots.header?.()}</header><main>{ctx.slots.default?.()}</main></div>)\n`,
    ),
  },
  {
    name: 'component with reactive prop',
    source: wrap(
      `<section><Box label={state.name.value} /></section>`,
      `const Box = defineVaporComponent((props) => <div class="box">{props.label}</div>, { props: ['label'] })\n`,
    ),
    updates: [(state) => (state.name.value = 'Bob')],
  },
  {
    name: 'component in list',
    source: wrap(
      `<section><Box v-for={item in state.list.value} label={item} /></section>`,
      `const Box = defineVaporComponent((props) => <div class="box">{props.label}</div>, { props: ['label'] })\n`,
    ),
    updates: [(state) => (state.list.value = ['x', 'y', 'z'])],
  },
  {
    name: 'component in conditional',
    source: wrap(
      `<section>{state.on.value ? <Box><b>x</b></Box> : <i>y</i>}</section>`,
      `const Box = defineVaporComponent((props, ctx) => <div class="box">{ctx.slots.default?.()}</div>)\n`,
    ),
    updates: [(state) => (state.on.value = false), (state) => (state.on.value = true)],
  },
  {
    name: 'nested components',
    source: wrap(
      `<section><Outer><Inner>{state.name.value}</Inner></Outer></section>`,
      `const Inner = defineVaporComponent((props, ctx) => <div class="inner">{ctx.slots.default?.()}</div>)\nconst Outer = defineVaporComponent((props, ctx) => <div class="outer">{ctx.slots.default?.()}</div>)\n`,
    ),
    updates: [(state) => (state.name.value = 'Bob')],
  },
  {
    name: 'component with fragment root',
    source: wrap(
      `<section><Multi /></section>`,
      `const Multi = defineVaporComponent(() => <Fragment><b>x</b><i>y</i></Fragment>)\n`,
    ),
  },
  {
    name: 'component with empty conditional child',
    source: wrap(
      `<section><Box>{state.on.value && <b>x</b>}</Box></section>`,
      `const Box = defineVaporComponent((props, ctx) => <div class="box">{ctx.slots.default?.()}</div>)\n`,
    ),
    updates: [(state) => (state.on.value = false), (state) => (state.on.value = true)],
  },

  // Directives and special elements
  {
    name: 'v-show directive',
    source: wrap(`<div v-show={state.on.value}>x</div>`),
    updates: [(state) => (state.on.value = false), (state) => (state.on.value = true)],
  },
  {
    name: 'v-text directive',
    source: wrap(`<div v-text={state.text.value}></div>`),
    updates: [(state) => (state.text.value = 'next')],
  },
  {
    name: 'v-html directive',
    source: wrap(`<div v-html={state.html.value}></div>`),
    updates: [(state) => (state.html.value = '<i>next</i>')],
  },
  {
    name: 'v-model input',
    source: wrap(`<input v-model={state.name.value} />`),
    updates: [(state) => (state.name.value = 'Bob')],
  },
  {
    name: 'svg element',
    source: wrap(`<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" /></svg>`),
  },
  {
    name: 'table element',
    source: wrap(`<table><tbody><tr><td>{state.name.value}</td></tr></tbody></table>`),
    updates: [(state) => (state.name.value = 'Bob')],
  },
]

for (const item of cases) {
  test(item.name, async () => {
    const warnings: string[] = []
    let phase: 'ssr' | 'hydrate' | 'update' = 'ssr'
    const warn = vi.spyOn(console, 'warn').mockImplementation((...args) => {
      const message = args.join(' ')
      // The SSR harness aliases `vue` to the browser build while server-renderer resolves
      // its own @vue/runtime-core copy, and defines vapor components through the runtime's
      // SSR wrapper: these two vdom-only warnings are artifacts of that setup.
      if (
        phase === 'ssr' &&
        (message.includes('withDirectives can only be used inside render functions.') ||
          message.includes('invoked outside of the render function'))
      ) {
        return
      }
      warnings.push(message)
    })
    try {
      const ssrCode = compile(item.source, { ssr: true })
      const ssrModule = evaluate(ssrCode)
      const ssrRoot = Vue.defineComponent({
        setup: () => () => ssrModule.default(),
      })
      const html = await renderToString(Vue.createSSRApp(ssrRoot))
      const container = document.createElement('div')
      container.innerHTML = html

      phase = 'hydrate'
      const vaporCode = compile(item.source, { vapor: true })
      const vaporModule = evaluate(vaporCode)
      Vue.createVaporSSRApp(vaporModule.default).mount(container)
      await Vue.nextTick()
      expect(stripComments(container.innerHTML)).toBe(stripComments(html))
      expect(warnings).toEqual([])

      phase = 'update'
      for (const update of item.updates ?? []) {
        update(vaporModule.state)
        await Vue.nextTick()

        const freshModule = evaluate(compile(item.source, { vapor: true }))
        for (const applied of item.updates ?? []) {
          applied(freshModule.state)
          if (applied === update) break
        }
        const freshContainer = document.createElement('div')
        Vue.createVaporApp(freshModule.default).mount(freshContainer)
        await Vue.nextTick()
        expect(stripComments(container.innerHTML)).toBe(stripComments(freshContainer.innerHTML))
        expect(warnings).toEqual([])
      }
    } finally {
      warn.mockRestore()
    }
  })
}
