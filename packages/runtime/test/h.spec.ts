// @vitest-environment happy-dom
//
// `vaporH` builds a block imperatively, so the nodes it returns have to take over the
// server's instead of sitting beside them. Everything here is one shape of that.

import { Fragment, createVaporApp, createVaporSSRApp, nextTick } from 'vue'
import { expect, test } from 'vite-plus/test'
import { vaporH as h } from '../src/h'
import { defineVaporComponent } from '../src/vapor'

const hydrate = async (html: string, render: () => any) => {
  const container = document.createElement('div')
  container.innerHTML = html
  const serverNodes = [...container.querySelectorAll('*')]
  createVaporSSRApp(defineVaporComponent(render)).mount(container)
  await nextTick()
  return { container, serverNodes }
}

const mount = async (render: () => any) => {
  const container = document.createElement('div')
  createVaporApp(defineVaporComponent(render)).mount(container)
  await nextTick()
  return container
}

test('mounts a text child', async () => {
  const container = await mount(() => h('div', null, 'a'))
  expect(container.innerHTML).toBe('<div>a</div>')
})

test('mounts an element child', async () => {
  // A node child is a block, not a slots object: it used to be read as one, and the
  // element vanished.
  const container = await mount(() => h('div', null, h('b', null, 'a')))
  expect(container.innerHTML).toBe('<div><b>a</b></div>')
})

test('mounts a Fragment child', async () => {
  // `h(Fragment, null, ...)` passes its children as a slots object, not a render function.
  const container = await mount(() =>
    h('section', null, () => h(Fragment, null, [h('b', null, 'a'), h('i', null, 'b')])),
  )
  expect(container.innerHTML).toBe('<section><b>a</b><i>b</i></section>')
})

test('mounts a component child', async () => {
  // A plain function component: `defineVaporComponent` widens the type to the whole
  // `VaporComponent` union, which `vaporH`'s overloads cannot narrow (see the note in
  // the summary), so the call would not typecheck for a reason unrelated to children.
  const Box = (_props: any, ctx: any) => h('div', { class: 'box' }, () => ctx.slots.default?.())
  const container = await mount(() => h(Box, {}, 'a'))
  expect(container.innerHTML).toBe('<div class="box">a</div>')
})

test('calls a listener passed to h() on an element', async () => {
  const calls: string[] = []
  const container = await mount(() => h('div', { onClick: () => calls.push('click') }))
  container.firstElementChild!.dispatchEvent(new Event('click'))
  expect(calls).toEqual(['click'])
})

test('calls a listener passed to h() on a component', async () => {
  const calls: string[] = []
  const Box = (_props: any) => h('div', { class: 'box' }, 'a')
  const container = await mount(() => h(Box, { onClick: () => calls.push('click') }))
  container.querySelector('.box')!.dispatchEvent(new Event('click'))
  expect(calls).toEqual(['click'])
})

test('hydrates a text child in place of the server node', async () => {
  const { container, serverNodes } = await hydrate('<div>a</div>', () => h('div', null, 'a'))
  expect(container.innerHTML).toBe('<div>a</div>')
  // Not "the text reads the same": the server's text node is the one the client writes
  // into. A fresh node would have made the server's a leftover to trim.
  expect(container.querySelector('div')!.firstChild!.nodeValue).toBe('a')
  expect(serverNodes[0]).toBe(container.querySelector('div'))
})

test('hydrates a run of text children', async () => {
  const { container } = await hydrate('<div>ab</div>', () => h('div', null, ['a', 'b']))
  expect(container.textContent).toBe('ab')
  expect(container.innerHTML).toBe('<div>ab</div>')
})

test('hydrates a component whose children are a plain value', async () => {
  // A plain function component: `defineVaporComponent` widens the type to the whole
  // `VaporComponent` union, which `vaporH`'s overloads cannot narrow (see the note in
  // the summary), so the call would not typecheck for a reason unrelated to children.
  const Box = (_props: any, ctx: any) => h('div', { class: 'box' }, () => ctx.slots.default?.())
  const { container, serverNodes } = await hydrate('<div class="box">a</div>', () =>
    h(Box, {}, 'a'),
  )
  expect(container.innerHTML).toBe('<div class="box">a</div>')
  expect(serverNodes[0]).toBe(container.querySelector('.box'))
})

test('hydrates an element child built by a thunk', async () => {
  // The thunk is what lets the block be built where it lands. An eagerly built `h('b')`
  // is created before the div it belongs to exists, and no insertion state names it then.
  const { container } = await hydrate('<div><b>a</b></div>', () =>
    h('div', null, () => h('b', null, 'a')),
  )
  expect(container.innerHTML).toBe('<div><b>a</b></div>')
})

test('hydrates two sibling thunks', async () => {
  const { container } = await hydrate('<section><div>a</div><p>b</p></section>', () =>
    h('section', null, [() => h('div', null, 'a'), () => h('p', null, 'b')]),
  )
  expect(container.innerHTML).toBe('<section><div>a</div><p>b</p></section>')
})

test('hydrates a number child', async () => {
  // `0` is a child, not an absent one: the text branch is chosen by type, not truthiness.
  const { container } = await hydrate('<div>0</div>', () => h('div', null, 0))
  expect(container.innerHTML).toBe('<div>0</div>')
})

test('hydrates an empty text child', async () => {
  // The server writes no text node for an empty string, so there is nothing to adopt.
  const { container } = await hydrate('<div></div>', () => h('div', null, ''))
  expect(container.innerHTML).toBe('<div></div>')
})

test('hydrates a child passed as a slot', async () => {
  // The third argument can be a slots object, not only a child. Its values are thunks, so
  // they are deferred like a function child and nothing is built too early.
  const { container } = await hydrate('<my-box><b>a</b></my-box>', () =>
    h('my-box', null, { default: () => h('b', null, 'a') }),
  )
  expect(container.innerHTML).toBe('<my-box><b>a</b></my-box>')
})

test('mounts a child that is already in the document', async () => {
  // A node that sits somewhere in the DOM is just a node to move, not a hydration problem.
  const host = document.createElement('div')
  document.body.append(host)
  try {
    const container = await mount(() => {
      const b = h('b', null, 'a')
      host.append(b)
      return h('div', null, b)
    })
    expect(container.innerHTML).toBe('<div><b>a</b></div>')
  } finally {
    host.remove()
  }
})

test('mounts and hydrates a thunk that returns several children', async () => {
  // The thunk has to hand its array back as one block; the nodes it builds are flat
  // siblings under the element, not nested blocks.
  const render = () => h('div', null, () => [h('b', null, 'x'), h('i', null, 'y')])
  const mounted = await mount(render)
  expect(mounted.innerHTML).toBe('<div><b>x</b><i>y</i></div>')

  const { container } = await hydrate('<div><b>x</b><i>y</i></div>', render)
  expect(container.innerHTML).toBe('<div><b>x</b><i>y</i></div>')
})
