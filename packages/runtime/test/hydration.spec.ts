// @vitest-environment happy-dom
//
// vuejs/vue-jsx#89: expression children lose their content when a vapor component
// hydrates server-rendered HTML.
//
// The two sides are built the way the two compilations build them: the server one out of
// vnodes (`ssr: true` compiles JSX to vnodes), the client one out of the DOM ops the
// vapor transform emits. Each case names the JSX source it mirrors, and the client ops
// are the compiler's own output for it. `createVaporSSRApp` walks that output against
// the server HTML.

import {
  createApp,
  createDynamicSlots,
  createIf,
  createVaporSSRApp,
  createVNode,
  nextTick,
  ref,
  setInsertionState,
  template,
} from 'vue'
import { expect, test } from 'vite-plus/test'
import { renderToString } from 'vue/server-renderer'
import {
  child,
  createComponent,
  defineVaporComponent,
  next,
  normalizeVaporSlots,
  nthChild,
  setNodes,
} from '../src/vapor'
import { normalizeVNode } from '../src/vdom'

// The SSR transform emits one vnode per child and wraps an expression in a thunk. Vue's
// server renderer writes a text run into the buffer as plain characters, so the whole run
// reaches the client as a single text node.
const serverHtml = (children: any[]) =>
  renderToString(
    createApp({
      setup: () => () =>
        createVNode(
          'div',
          null,
          children.map((node) => normalizeVNode(node)),
        ),
    }),
  )

const hydrate = async (html: string, render: () => Node) => {
  const container = document.createElement('div')
  container.innerHTML = html
  createVaporSSRApp(defineVaporComponent(render)).mount(container)
  await nextTick()
  return container
}

test('hydrates a run of static text and an expression', async () => {
  // <div>Welcome back, {name.value}</div>
  const name = ref('Ann')
  const html = await serverHtml(['Welcome back, ', () => name.value])
  expect(html).toBe('<div>Welcome back, Ann</div>')

  // const _x0 = _child(_t0())
  // _setNodes(_x0, "Welcome back, ", () => name.value)
  const tpl = template('<div> ', 1)
  const container = await hydrate(html, () => {
    const node = tpl()
    setNodes(child(node as ParentNode)!, 'Welcome back, ', () => name.value)
    return node
  })

  expect(container.innerHTML).toBe('<div>Welcome back, Ann</div>')
})

test('hydrates a run that starts with an expression', async () => {
  // <div>{name.value} is here</div>
  const name = ref('Ann')
  const html = await serverHtml([() => name.value, ' is here'])
  expect(html).toBe('<div>Ann is here</div>')

  // _setNodes(_x0, () => name.value, " is here")
  const tpl = template('<div> ', 1)
  const container = await hydrate(html, () => {
    const node = tpl()
    setNodes(child(node as ParentNode)!, () => name.value, ' is here')
    return node
  })

  expect(container.innerHTML).toBe('<div>Ann is here</div>')
})

test('keeps one text node per child of the run', async () => {
  // <div>a{name.value}b</div>
  const name = ref('X')
  const html = await serverHtml(['a', () => name.value, 'b'])
  expect(html).toBe('<div>aXb</div>')

  // _setNodes(_x0, "a", () => name.value, "b")
  const tpl = template('<div> ', 1)
  const container = await hydrate(html, () => {
    const node = tpl()
    setNodes(child(node as ParentNode)!, 'a', () => name.value, 'b')
    return node
  })
  const div = container.firstElementChild as HTMLElement
  const hydrated = [...div.childNodes]
  expect(hydrated.map((node) => node.nodeValue)).toEqual(['a', 'X', 'b'])

  name.value = 'Y'
  await nextTick()
  const updated = [...div.childNodes]
  // The static children keep their nodes and only the expression's own text node is
  // rewritten, which is what a client mount produces.
  expect(updated.map((node) => node.nodeValue)).toEqual(['a', 'Y', 'b'])
  expect(updated[0]).toBe(hydrated[0])
  expect(updated[1]).toBe(hydrated[1])
  expect(updated[2]).toBe(hydrated[2])
})

test('hydrates several expressions in one run', async () => {
  // <div>a{x}b{y}c</div>
  const x = ref('X')
  const y = ref('Y')
  const html = await serverHtml(['a', () => x.value, 'b', () => y.value, 'c'])
  expect(html).toBe('<div>aXbYc</div>')

  // _setNodes(_x0, "a", () => x, "b", () => y, "c")
  const tpl = template('<div> ', 1)
  const container = await hydrate(html, () => {
    const node = tpl()
    setNodes(
      child(node as ParentNode)!,
      'a',
      () => x.value,
      'b',
      () => y.value,
      'c',
    )
    return node
  })
  const div = container.firstElementChild as HTMLElement
  expect([...div.childNodes].map((node) => node.nodeValue)).toEqual(['a', 'X', 'b', 'Y', 'c'])

  x.value = '1'
  y.value = '2'
  await nextTick()
  expect([...div.childNodes].map((node) => node.nodeValue)).toEqual(['a', '1', 'b', '2', 'c'])
})

test('leaves a sibling after the run reachable', async () => {
  // <div>a{x}b<span>{y}</span></div>
  const x = ref('X')
  const y = ref('Y')
  const html = await serverHtml([
    'a',
    () => x.value,
    'b',
    createVNode('span', null, [normalizeVNode(() => y.value)]),
  ])
  expect(html).toBe('<div>aXb<span>Y</span></div>')

  // const _n0 = _child(_n2)
  // const _n1 = _next(_n0)          <- located before the run is filled
  // _setNodes(_n0, "a", () => x, "b")
  // const _x1 = _child(_n1)
  // _setNodes(_x1, () => y)
  const tpl = template('<div> <span> ', 1)
  const container = await hydrate(html, () => {
    const node = tpl()
    const n0 = child(node as ParentNode)!
    const n1 = next(n0)
    setNodes(n0, 'a', () => x.value, 'b')
    setNodes(child(n1 as ParentNode)!, () => y.value)
    return node
  })

  expect(container.innerHTML).toBe('<div>aXb<span>Y</span></div>')

  x.value = '1'
  y.value = '2'
  await nextTick()
  expect(container.innerHTML).toBe('<div>a1b<span>2</span></div>')
})

test('adopts the element a single expression renders', async () => {
  // <main><div>{on.value && <b>yes</b>}</div></main>
  const on = ref(true)
  const yes = template('<b>yes', 3)
  const html = await serverHtml([createVNode('div', null, [createVNode('b', null, 'yes')])])
  expect(html).toBe('<div><div><b>yes</b></div></div>')

  // const _n0 = _child(_n1)
  // const _x0 = _child(_n0)
  // _setNodes(_x0, () => on.value && _t1())
  const tpl = template('<div><div> ', 1)
  const container = await hydrate(html, () => {
    const node = tpl()
    setNodes(child(child(node as ParentNode)! as ParentNode)!, () => on.value && yes())
    return node
  })
  const div = container.firstElementChild!.firstElementChild as HTMLElement
  expect(div.innerHTML).toBe('<b>yes</b>')

  on.value = false
  await nextTick()
  expect(div.innerHTML).toBe('')

  on.value = true
  await nextTick()
  expect(div.innerHTML).toBe('<b>yes</b>')
})

test('adopts the nodes a list expression renders', async () => {
  // <main><ul>{items.value.map((item) => <li>{item.id}</li>)}</ul></main>
  const items = ref([{ id: 1 }])
  const li = template('<li> ', 1)
  const html = await serverHtml([createVNode('ul', null, [createVNode('li', null, '1')])])
  expect(html).toBe('<div><ul><li>1</li></ul></div>')

  // const _x0 = _child(_child(_n1))
  // _setNodes(_x0, () => items.value.map((item) => _t1()))
  const tpl = template('<div><ul> ', 1)
  const container = await hydrate(html, () => {
    const node = tpl()
    setNodes(child(child(node as ParentNode)! as ParentNode)!, () =>
      items.value.map((item) => {
        const element = li()
        setNodes(child(element as ParentNode)!, () => item.id)
        return element
      }),
    )
    return node
  })
  const ul = container.querySelector('ul') as HTMLElement
  expect(ul.innerHTML).toBe('<li>1</li>')

  items.value = [{ id: 2 }, { id: 3 }]
  await nextTick()
  expect(ul.innerHTML).toBe('<li>2</li><li>3</li>')
})

// A text ternary used to compile to `createIf` branches built by `createNodes`, which hands
// back an array: the branch had no node to claim, so the anchor it inserted into was null
// and the render threw — taking every effect created after it with it.
test('hydrates a branch that renders text', async () => {
  // <div>{on.value ? 'on' : 'off'}</div>
  const on = ref(true)
  const html = await serverHtml(['on'])
  expect(html).toBe('<div>on</div>')

  // const _n0 = _createIf(() => on ? 0 : 1, (_i) => { ... }, 10, 0, 3)
  const blank = template(' ')
  const tpl = template('<div>', 1)
  const container = await hydrate(html, () => {
    const node = tpl()
    setInsertionState(node as ParentNode)
    createIf(
      () => (on.value ? 0 : 1),
      (_i) => (_i === 0 ? setNodes(blank() as Node, 'on') : setNodes(blank() as Node, 'off')),
      10,
      0,
      3,
    )
    return node as Node
  })
  const div = container.firstElementChild as HTMLElement
  expect(div.textContent).toBe('on')

  on.value = false
  await nextTick()
  expect(div.textContent).toBe('off')

  on.value = true
  await nextTick()
  expect(div.textContent).toBe('on')
})

// The slot of a component runs inside that component's render, so the insertion state the
// parent left behind points at the parent's root. A `template(" ")` in the slot would claim a
// node there, and the run would land beside the component instead of in it.
test('builds a slot block where it lands, not where the parent left the state', async () => {
  // <Box>a {name.value} b</Box>, which the vnode renderer writes as bare text.
  const name = ref('Ann')

  const Box = defineVaporComponent((_props: any, ctx: any) => {
    const node = template('<div class="box"> ', 1)()
    setNodes(child(node as ParentNode)!, () => ctx.slots.default?.())
    return node
  })

  const App = defineVaporComponent(() => {
    const node = template('<section>', 1)()
    setInsertionState(node as ParentNode)
    const box = createComponent(Box, null, () =>
      setNodes(template(' ')(), 'a ', () => name.value, ' b'),
    )
    setNodes(node, box)
    return node
  })

  const container = document.createElement('div')
  container.innerHTML = '<section><div class="box">a Ann b</div></section>'
  createVaporSSRApp(App).mount(container)
  await nextTick()

  expect(container.innerHTML).toBe('<section><div class="box">a Ann b</div></section>')

  name.value = 'Bob'
  await nextTick()
  expect(container.innerHTML).toBe('<section><div class="box">a Bob b</div></section>')
})

// The vdom renderer wraps a component's slot children in `<!--[-->`…`<!--]-->`, and vapor
// steps over any range as one logical child: `child()` hands the block the open comment, so
// the block used to render its content beside the range instead of in it. The range is this
// block's own server render, so the block takes it over.
for (const marker of ['[', '[$']) {
  test(`takes over the ${marker} range the server wrapped its children in`, async () => {
    const name = ref('Ann')

    const Box = defineVaporComponent((_props: any, ctx: any) => {
      const node = template('<div class="box"> ', 1)()
      setNodes(child(node as ParentNode)!, () => ctx.slots.default?.())
      return node
    })

    const App = defineVaporComponent(() => {
      const node = template('<section>', 1)()
      setInsertionState(node as ParentNode)
      const box = createComponent(Box, null, () =>
        setNodes(template(' ')(), 'a ', () => name.value, ' b'),
      )
      setNodes(node, box)
      return node
    })

    const html = `<section><div class="box"><!--${marker}-->a Ann b<!--]--></div></section>`
    const container = document.createElement('div')
    container.innerHTML = html
    createVaporSSRApp(App).mount(container)
    await nextTick()

    // One copy: the block adopted the node the range held instead of adding a second.
    expect(container.innerHTML).toBe(html)

    name.value = 'Bob'
    await nextTick()
    expect(container.innerHTML).toBe(
      `<section><div class="box"><!--${marker}-->a Bob b<!--]--></div></section>`,
    )
  })
}

test('takes over a range holding the rows of a list', async () => {
  // <ul>{items.value.map((item) => <li>{item.id}</li>)}</ul>
  const items = ref([{ id: 1 }])
  const ul = template('<ul> ', 1)
  const row = template('<li> ', 1)

  const html = '<ul><!--[--><li>1</li><!--]--></ul>'
  const container = document.createElement('div')
  container.innerHTML = html
  createVaporSSRApp(
    defineVaporComponent(() => {
      const node = ul()
      setNodes(child(node as ParentNode)!, () =>
        items.value.map((item) => {
          const li = row()
          setNodes(child(li as ParentNode)!, () => item.id)
          return li
        }),
      )
      return node
    }),
  ).mount(container)
  await nextTick()

  expect(container.innerHTML).toBe(html)

  items.value = [{ id: 2 }, { id: 3 }]
  await nextTick()
  expect(container.innerHTML).toBe('<ul><!--[--><li>2</li><li>3</li><!--]--></ul>')
})

// `<ul>{items.value.map((item) => <li>{item}</li>)}</ul>` compiles to one `setNodes` over the
// range whose thunk builds a `template()` per row. Every row has to adopt the next node the
// range holds; a row that builds beside the previous one instead nests inside it.
test('hydrates a list expression with more than one row', async () => {
  const items = ref([1, 2, 3])
  const ul = template('<ul> ', 1)
  const row = template('<li> ', 1)

  const html = '<ul><!--[--><li>1</li><li>2</li><li>3</li><!--]--></ul>'
  const container = await hydrate(html, () => {
    const node = ul()
    setNodes(child(node as ParentNode)!, () =>
      items.value.map((item) => {
        const li = row()
        setNodes(child(li as ParentNode, true), () => item)
        return li
      }),
    )
    return node as Node
  })

  expect(container.innerHTML).toBe(html)
  expect([...container.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['1', '2', '3'])

  items.value = [4, 5]
  await nextTick()
  expect(container.innerHTML).toBe('<ul><!--[--><li>4</li><li>5</li><!--]--></ul>')
})

// The state the rows leave behind must not reach whatever comes after the list.
test('hydrates a list expression followed by a sibling', async () => {
  const items = ref(['a', 'b'])
  const tpl = template('<section><ul> <p>after', 1)
  const row = template('<li> ', 1)

  const html = '<section><ul><!--[--><li>a</li><li>b</li><!--]--></ul><p>after</p></section>'
  const container = await hydrate(html, () => {
    const node = tpl()
    const ul = child(node as ParentNode)!
    setNodes(child(ul as ParentNode)!, () =>
      items.value.map((item) => {
        const li = row()
        setNodes(child(li as ParentNode, true), () => item)
        return li
      }),
    )
    return node as Node
  })

  expect(container.innerHTML).toBe(html)
})

// A row that renders a tree, not just text: `<li><b>{item}</b></li>` fills the `<b>`, one
// level below the row. The state that fill leaves has to advance to the next row, not to the
// node after the `<b>` — which is nothing.
test('hydrates rows that render a nested element', async () => {
  const items = ref([1, 2])
  const ul = template('<ul> ', 1)
  const row = template('<li><b> ', 1)

  const html = '<ul><!--[--><li><b>1</b></li><li><b>2</b></li><!--]--></ul>'
  const container = await hydrate(html, () => {
    const node = ul()
    setNodes(child(node as ParentNode)!, () =>
      items.value.map((item) => {
        const li = row()
        // const _x1 = _child(_child(_n1))
        const b = child(li as ParentNode)!
        setNodes(child(b as ParentNode, true), () => item)
        return li
      }),
    )
    return node as Node
  })

  expect(container.innerHTML).toBe(html)
  expect([...container.querySelectorAll('b')].map((b) => b.textContent)).toEqual(['1', '2'])
})

// --- the range a block takes over ---------------------------------------------------
//
// `child()` hands a block the open comment of the range the server wrapped its children
// in, and the block adopts what the range holds instead of rendering beside it. These are
// the shapes that branch has to survive.

test('takes over a range that holds an element', async () => {
  // <div><Box><b>hi</b></Box></div>
  const html = '<div><!--[--><b>hi</b><!--]--></div>'
  const container = document.createElement('div')
  container.innerHTML = html
  const serverB = container.querySelector('b')!

  const div = template('<div>', 1)
  const b = template('<b> ', 1)
  createVaporSSRApp(
    defineVaporComponent(() => {
      const node = div()
      setNodes(child(node as ParentNode)!, () => {
        const el = b()
        setNodes(child(el as ParentNode)!, 'hi')
        return el
      })
      return node as Node
    }),
  ).mount(container)
  await nextTick()

  expect(container.innerHTML).toBe(html)
  // The server's element is the block's element, not a second one beside it.
  expect(container.querySelector('b')).toBe(serverB)
})

test('fills an empty range', async () => {
  const html = '<div><!--[--><!--]--></div>'
  const tpl = template('<div>', 1)
  const container = await hydrate(html, () => {
    const node = tpl()
    setNodes(child(node as ParentNode)!, 'x')
    return node as Node
  })

  expect(container.innerHTML).toBe('<div><!--[-->x<!--]--></div>')
})

test('takes over nested ranges, one block each', async () => {
  // <div><Box><ul>{items.value.map((item) => <li>{item.id}</li>)}</ul></Box></div>
  const items = ref([{ id: 1 }])
  const html = '<div><!--[--><ul><!--[--><li>1</li><!--]--></ul><!--]--></div>'

  const div = template('<div>', 1)
  const ul = template('<ul> ', 1)
  const row = template('<li> ', 1)
  const container = await hydrate(html, () => {
    const node = div()
    setNodes(child(node as ParentNode)!, () => {
      const list = ul()
      setNodes(child(list as ParentNode)!, () =>
        items.value.map((item) => {
          const li = row()
          setNodes(child(li as ParentNode)!, () => item.id)
          return li
        }),
      )
      return list
    })
    return node as Node
  })

  expect(container.innerHTML).toBe(html)

  items.value = [{ id: 2 }]
  await nextTick()
  expect(container.innerHTML).toBe('<div><!--[--><ul><!--[--><li>2</li><!--]--></ul><!--]--></div>')
})

test('drops the range content when the value renders nothing', async () => {
  const show = ref(false)
  const html = '<div><!--[--><b>hi</b><!--]--></div>'

  const div = template('<div>', 1)
  const b = template('<b> ', 1)
  const container = await hydrate(html, () => {
    const node = div()
    setNodes(child(node as ParentNode)!, () => {
      if (!show.value) return null
      const el = b()
      setNodes(child(el as ParentNode)!, 'hi')
      return el
    })
    return node as Node
  })

  expect(container.innerHTML).toBe('<div><!--[--><!--]--></div>')

  show.value = true
  await nextTick()
  expect(container.innerHTML).toBe('<div><!--[--><b>hi</b><!--]--></div>')
})

test('replaces the range content when the value changes shape', async () => {
  // Text on the server, an element on the client: the text has to go.
  const html = '<div><!--[-->text<!--]--></div>'
  const div = template('<div>', 1)
  const b = template('<b> ', 1)
  const container = await hydrate(html, () => {
    const node = div()
    setNodes(child(node as ParentNode)!, () => {
      const el = b()
      setNodes(child(el as ParentNode)!, 'text')
      return el
    })
    return node as Node
  })

  expect(container.innerHTML).toBe('<div><!--[--><b>text</b><!--]--></div>')
})

test('renders a value into an element the server left empty', async () => {
  // <section>{on.value && <b>yes</b>}</section>, server-rendered with `on` false: the
  // section has no children at all, so `child()` finds nothing to anchor the block to.
  const html = '<section></section>'
  const tpl = template('<section> ', 1)
  const b = template('<b> ', 1)
  const container = await hydrate(html, () => {
    const node = tpl()
    // const _x0 = _child(_n0, true)
    setNodes(child(node as ParentNode, true), () => {
      const el = b()
      setNodes(child(el as ParentNode)!, 'yes')
      return el
    })
    return node as Node
  })

  expect(container.innerHTML).toBe('<section><b>yes</b></section>')
})

test('writes a run into a comment the server left for an empty branch', async () => {
  const html = '<div><!----></div>'
  const tpl = template('<div>', 1)
  const container = await hydrate(html, () => {
    const node = tpl()
    setNodes(child(node as ParentNode)!, 'x')
    return node as Node
  })

  expect(container.textContent).toBe('x')
})

// `<Comp v-for={item in list}>{item}</Comp>` hands the item over as
// `{ $: [() => normalizeVaporSlots(item)] }`, so the slot's block is the one `createNodes`
// builds: it resolves the value with no anchor, and the block is a fragment of its own
// nodes rather than the text node the server wrote.
test('hydrates children a component receives as a plain value', async () => {
  const item = ref('a')
  const Box = defineVaporComponent((_props: any, ctx: any) => {
    const node = template('<div class="box"> ', 1)()
    setNodes(child(node as ParentNode, true), () => ctx.slots.default?.())
    return node
  })

  const App = defineVaporComponent(() => {
    const node = template('<section>', 1)()
    setInsertionState(node as ParentNode)
    const box = createComponent(Box, null, {
      $: createDynamicSlots([() => normalizeVaporSlots(item.value)]),
    })
    setNodes(node, box)
    return node
  })

  const container = document.createElement('div')
  container.innerHTML = '<section><div class="box">a</div></section>'
  createVaporSSRApp(App).mount(container)
  await nextTick()

  expect(container.innerHTML).toBe('<section><div class="box">a</div></section>')

  item.value = 'b'
  await nextTick()
  expect(container.innerHTML).toBe('<section><div class="box">b</div></section>')
})

// The same slot, handed a number: the server writes it as text, and the block `createNodes`
// builds for it is a fragment all the same.
test('hydrates a number a component receives as a plain value', async () => {
  const count = ref(1)
  const Box = defineVaporComponent((_props: any, ctx: any) => {
    const node = template('<div class="box"> ', 1)()
    setNodes(child(node as ParentNode, true), () => ctx.slots.default?.())
    return node
  })

  const App = defineVaporComponent(() => {
    const node = template('<section>', 1)()
    setInsertionState(node as ParentNode)
    const box = createComponent(Box, null, {
      $: createDynamicSlots([() => normalizeVaporSlots(count.value)]),
    })
    setNodes(node, box)
    return node
  })

  const container = document.createElement('div')
  container.innerHTML = '<section><div class="box">1</div></section>'
  createVaporSSRApp(App).mount(container)
  await nextTick()

  expect(container.innerHTML).toBe('<section><div class="box">1</div></section>')

  count.value = 2
  await nextTick()
  expect(container.innerHTML).toBe('<section><div class="box">2</div></section>')
})

// `<Comp>{on.value && 'x'}</Comp>` with `on` false: the server writes nothing, so the box has
// no children and `child()` finds none to anchor the block to.
test('hydrates a slot value that renders nothing', async () => {
  const on = ref(false)
  const Box = defineVaporComponent((_props: any, ctx: any) => {
    const node = template('<div class="box"> ', 1)()
    setNodes(child(node as ParentNode, true), () => ctx.slots.default?.())
    return node
  })

  const App = defineVaporComponent(() => {
    const node = template('<section>', 1)()
    setInsertionState(node as ParentNode)
    const box = createComponent(Box, null, {
      $: createDynamicSlots([() => normalizeVaporSlots(on.value && 'x')]),
    })
    setNodes(node, box)
    return node
  })

  const container = document.createElement('div')
  container.innerHTML = '<section><div class="box"></div></section>'
  createVaporSSRApp(App).mount(container)
  await nextTick()

  expect(container.innerHTML).toBe('<section><div class="box"></div></section>')

  on.value = true
  await nextTick()
  expect(container.innerHTML).toBe('<section><div class="box">x</div></section>')
})

// A run that ends with a conditional block: the server wrote `<b>yes</b>` and the text after
// it as siblings, and the blank template slot `child(..., true)` finds sits in front of the
// block. The block takes the server element; the trailing text takes the placeholder.
test('hydrates a text run with a conditional block before its tail', async () => {
  const on = ref(true)
  const t0 = template('<section> ', 1)
  const t1 = template('<b>yes', 3)
  const container = await hydrate('<section><b>yes</b> tail</section>', () => {
    const node = t0()
    setNodes(child(node as ParentNode, true), () => on.value && t1(), ' tail')
    return node as Node
  })

  expect(container.innerHTML).toBe('<section><b>yes</b> tail</section>')
  on.value = false
  await nextTick()
  expect(container.innerHTML).toBe('<section> tail</section>')
})

test('hydrates a text run with a conditional block after its head', async () => {
  const on = ref(true)
  const t0 = template('<section> ', 1)
  const t1 = template('<b>yes', 3)
  const container = await hydrate('<section>head <b>yes</b></section>', () => {
    const node = t0()
    setNodes(child(node as ParentNode, true), 'head ', () => on.value && t1())
    return node as Node
  })

  expect(container.innerHTML).toBe('<section>head <b>yes</b></section>')
  on.value = false
  await nextTick()
  expect(container.innerHTML).toBe('<section>head </section>')
})

test('hydrates a conditional block after a static element', async () => {
  const on = ref(true)
  const t0 = template('<section><b>x</b> </section>', 1)
  const t1 = template('<b>yes', 3)
  const container = await hydrate('<section><b>x</b><b>yes</b></section>', () => {
    const node = t0()
    setNodes(next(child(node as ParentNode)!, true), () => on.value && t1())
    return node as Node
  })

  expect(container.innerHTML).toBe('<section><b>x</b><b>yes</b></section>')
  on.value = false
  await nextTick()
  expect(container.innerHTML).toBe('<section><b>x</b></section>')
})

// vdom SSR wraps a JSX fragment in `<!--[-->`…`<!--]-->`; vapor inlines the fragment's
// children into the parent template. The client has to unwrap the range to reach the nodes.
test('hydrates a dynamic text inside a fragment range', async () => {
  const name = ref('Ann')
  const t = template('<section> ', 1)
  const container = await hydrate('<section><!--[-->Ann<!--]--></section>', () => {
    const node = t()
    setNodes(child(node as ParentNode, true), () => name.value)
    return node as Node
  })

  expect(container.innerHTML).toBe('<section><!--[-->Ann<!--]--></section>')
  name.value = 'Bob'
  await nextTick()
  expect(container.innerHTML).toBe('<section><!--[-->Bob<!--]--></section>')
})

test('hydrates a text run followed by a static sibling', async () => {
  const name = ref('Ann')
  const t = template('<section> <b>x</b></section>', 1)
  const container = await hydrate('<section>Ann<b>x</b></section>', () => {
    const node = t()
    setNodes(child(node as ParentNode, true), () => name.value)
    return node as Node
  })

  expect(container.innerHTML).toBe('<section>Ann<b>x</b></section>')
  name.value = 'Bob'
  await nextTick()
  expect(container.innerHTML).toBe('<section>Bob<b>x</b></section>')
})

test('hydrates a dynamic sibling after a static fragment', async () => {
  const name = ref('Ann')
  const t = template('<section><b>x</b><i>y</i> </section>', 1)
  const container = await hydrate('<section><!--[--><b>x</b><i>y</i><!--]-->Ann</section>', () => {
    const node = t()
    setNodes(nthChild(node as ParentNode, 2, true), () => name.value)
    return node as Node
  })

  expect(container.innerHTML).toBe('<section><!--[--><b>x</b><i>y</i><!--]-->Ann</section>')
  name.value = 'Bob'
  await nextTick()
  expect(container.innerHTML).toBe('<section><!--[--><b>x</b><i>y</i><!--]-->Bob</section>')
})

test('hydrates a conditional block after a static fragment', async () => {
  const on = ref(true)
  const t = template('<section><b>x</b><i>y</i> </section>', 1)
  const t1 = template('<u>u', 3)
  const container = await hydrate(
    '<section><!--[--><b>x</b><i>y</i><!--]--><u>u</u></section>',
    () => {
      const node = t()
      setNodes(nthChild(node as ParentNode, 2, true), () => on.value && t1())
      return node as Node
    },
  )

  expect(container.innerHTML).toBe('<section><!--[--><b>x</b><i>y</i><!--]--><u>u</u></section>')
  on.value = false
  await nextTick()
  expect(container.innerHTML).toBe('<section><!--[--><b>x</b><i>y</i><!--]--></section>')
})

test('hydrates a text run after a static fragment', async () => {
  const name = ref('Ann')
  const t = template('<section><b>x</b><i>y</i> </section>', 1)
  const container = await hydrate(
    '<section><!--[--><b>x</b><i>y</i><!--]-->Ann tail</section>',
    () => {
      const node = t()
      setNodes(nthChild(node as ParentNode, 2, true), () => name.value, ' tail')
      return node as Node
    },
  )

  expect(container.innerHTML).toBe('<section><!--[--><b>x</b><i>y</i><!--]-->Ann tail</section>')
  name.value = 'Bob'
  await nextTick()
  expect(container.innerHTML).toBe('<section><!--[--><b>x</b><i>y</i><!--]-->Bob tail</section>')
})

// A slot with several templates returns an array of blocks; each block hydrates against the
// next server node, so a trailing conditional does not land inside the previous element.
test('hydrates a slot that returns several templates', async () => {
  const name = ref('Ann')
  const on = ref(true)
  const tBox = template('<div class=box> ', 1)
  const tB = template('<b>x</b>', 2)
  const tI = template('<i> </i>')
  const tU = template('<u>u</u>', 2)
  const tYes = template('<b>yes', 3)
  const Box = defineVaporComponent((_props: any, ctx: any) => {
    const node = tBox()
    setNodes(child(node as ParentNode, true), () => ctx.slots.default?.())
    return node
  })
  const tMain = template('<main><section id=box></section><section id=cond> </section></main>', 1)
  const container = document.createElement('div')
  container.innerHTML =
    '<main><section id="box"><div class="box"><!--[--><b>x</b><i>Ann</i><u>u</u><!--]--></div></section><section id="cond"><b>yes</b> tail</section></main>'
  createVaporSSRApp(
    defineVaporComponent(() => {
      const main = tMain()
      const boxSection = child(main as ParentNode)!
      const condSection = next(boxSection)!
      setInsertionState(boxSection as ParentNode)
      createComponent(Box, null, () => {
        const b = tB()
        const i = tI()
        const u = tU()
        setNodes(child(i as ParentNode, true), () => name.value)
        return [b, i, u]
      })
      setNodes(child(condSection as ParentNode, true), () => on.value && tYes(), ' tail')
      return main
    }),
  ).mount(container)
  await nextTick()

  expect(container.innerHTML).toBe(
    '<main><section id="box"><div class="box"><!--[--><b>x</b><i>Ann</i><u>u</u><!--]--></div></section><section id="cond"><b>yes</b> tail</section></main>',
  )
  name.value = 'Bob'
  await nextTick()
  expect(container.querySelector('#box')!.innerHTML).toBe(
    '<div class="box"><!--[--><b>x</b><i>Bob</i><u>u</u><!--]--></div>',
  )
})

test('hydrates a text run anchored at a server range start', async () => {
  // <section>{on.value && <Fragment><b>x</b></Fragment>}text</section>
  const on = ref(true)
  const tSection = template('<section> ', 1)
  const tB = template('<b>x</b>', 2)
  const container = await hydrate('<section><!--[--><b>x</b><!--]-->text</section>', () => {
    const node = tSection()
    setNodes(child(node as ParentNode, true)!, () => on.value && tB(), 'text')
    return node
  })

  expect(container.innerHTML).toBe('<section><!--[--><b>x</b><!--]-->text</section>')
  on.value = false
  await nextTick()
  expect(container.innerHTML).toBe('<section><!--[--><!--]-->text</section>')
})

test('hydrates an empty comment marker before a text run', async () => {
  // <section>{on.value && <Fragment><b>x</b></Fragment>}text</section> with the branch off.
  const on = ref(false)
  const tSection = template('<section> ', 1)
  const tB = template('<b>x</b>', 2)
  const container = await hydrate('<section><!---->text</section>', () => {
    const node = tSection()
    setNodes(child(node as ParentNode, true)!, () => on.value && tB(), 'text')
    return node
  })

  expect(container.innerHTML).toBe('<section><!---->text</section>')
  on.value = true
  await nextTick()
  expect(container.innerHTML).toBe('<section><b>x</b>text</section>')
})

test('hydrates a dynamic text before an element the server rendered', async () => {
  // <section>{name.value}<b>x</b></section> with an empty initial value: SSR writes no
  // text node, so the run's anchor is the element itself.
  const name = ref('')
  const tSection = template('<section> <b>x</b>', 1)
  const container = await hydrate('<section><b>x</b></section>', () => {
    const node = tSection()
    setNodes(child(node as ParentNode, true)!, () => name.value)
    return node
  })

  expect(container.innerHTML).toBe('<section><b>x</b></section>')
  name.value = 'Bob'
  await nextTick()
  expect(container.innerHTML).toBe('<section>Bob<b>x</b></section>')
})

test('hydrates text into a server range taken over by the run', async () => {
  // <section><Fragment>{name.value}</Fragment></section>
  const name = ref('Ann')
  const tSection = template('<section> ', 1)
  const container = await hydrate('<section><!--[-->Ann<!--]--></section>', () => {
    const node = tSection()
    setNodes(child(node as ParentNode, true)!, () => name.value)
    return node
  })

  expect(container.innerHTML).toBe('<section><!--[-->Ann<!--]--></section>')
  name.value = 'Bob'
  await nextTick()
  expect(container.innerHTML).toBe('<section><!--[-->Bob<!--]--></section>')
})

test('hydrates text into a server range with the isText hint', async () => {
  // `child(node, true)` keeps the server's range instead of seeding a blank text node in
  // front of it; the text value takes over the range's inner node.
  const name = ref('Ann')
  const tSection = template('<section> ', 1)
  const container = await hydrate('<section><!--[-->Ann<!--]--></section>', () => {
    const node = tSection()
    setNodes(child(node as ParentNode, true)!, () => name.value)
    return node
  })

  expect(container.innerHTML).toBe('<section><!--[-->Ann<!--]--></section>')
  name.value = 'Bob'
  await nextTick()
  expect(container.innerHTML).toBe('<section><!--[-->Bob<!--]--></section>')
})

test('text accessors keep the server node when there is one', async () => {
  // <section>text<b>x</b></section>: a text run before an element must not seed a blank
  // text node in front of the element the run is about to hydrate.
  const tSection = template('<section> <b>x</b>', 1)
  const container = await hydrate('<section>text<b>x</b></section>', () => {
    const node = tSection()
    const anchor = child(node as ParentNode, true)!
    expect(anchor.nodeType).toBe(3)
    expect((anchor as CharacterData).data).toBe('text')
    setNodes(anchor, 'text')
    const b = next(anchor)!
    expect(b.nodeType).toBe(1)
    return node
  })
  expect(container.innerHTML).toBe('<section>text<b>x</b></section>')
})

test('unwraps a server range at a text position in a multi-value run', async () => {
  // A range inside a text run (the server wrapped one value in a fragment) is unwrapped
  // and its first inner node becomes the next server unit for the rest of the run.
  const tpl = template('<div> ', 1)
  const container = await hydrate('<div>a<!--[-->Ann<!--]--></div>', () => {
    const node = tpl()
    setNodes(child(node as ParentNode)!, 'a', 'Ann')
    return node
  })
  expect(container.innerHTML).toBe('<div>aAnn</div>')
})
