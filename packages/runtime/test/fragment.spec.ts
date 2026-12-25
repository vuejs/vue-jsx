// @vitest-environment happy-dom
//
// `<Fragment>` in vapor. The compiler emits it like a component
// (`_createComponent(Fragment, null, <render>)`), but a fragment has no instance and no
// anchor: it renders its children as a multi-root block of its own. `createComponent`
// turns it into `createIf`'s once multi-root path, which inserts the children in place on
// mount and claims the server's `<!--[-->`…`<!--]-->` range while hydrating.
//
// Each case names the JSX it mirrors; the client ops are the compiler's own output.

import { expect, test } from 'vite-plus/test'
import {
  Fragment,
  child,
  createApp,
  createIf,
  createVaporApp,
  createVaporSSRApp,
  createVNode,
  nextTick,
  ref,
  setInsertionState,
  template,
  txt,
} from 'vue'
import { renderToString } from 'vue/server-renderer'
import { createComponent, defineVaporComponent, setNodes } from '../src/vapor'

const ssrHtml = (render: () => any) => renderToString(createApp({ setup: () => () => render() }))

test('mounts a static Fragment inside an element', async () => {
  // <section><Fragment><b>x</b><i>y</i></Fragment></section>
  const el = document.createElement('div')
  createVaporApp(
    defineVaporComponent(() => {
      const sec = template('<section>')()
      setInsertionState(sec as ParentNode)
      createComponent(
        Fragment,
        null,
        () => {
          const b = template('<b>x</b>', 2)()
          const i = template('<i>y</i>', 2)()
          return [b, i]
        },
        true,
      )
      return sec
    }),
  ).mount(el)
  await nextTick()
  expect(el.innerHTML).toBe('<section><b>x</b><i>y</i></section>')
})

test('mounts a static Fragment with a sibling after it', async () => {
  // <section><Fragment><b>x</b><i>y</i></Fragment><p>z</p></section>
  // The template puts a `<!>` placeholder at the fragment position; like a component's
  // anchor it stays in the DOM.
  const el = document.createElement('div')
  createVaporApp(
    defineVaporComponent(() => {
      const sec = template('<section><!><p>z', 1)()
      const anchor = child(sec as ParentNode)!
      setInsertionState(sec as ParentNode, anchor)
      createComponent(
        Fragment,
        null,
        () => {
          const b = template('<b>x</b>', 2)()
          const i = template('<i>y</i>', 2)()
          return [b, i]
        },
        true,
      )
      return sec
    }),
  ).mount(el)
  await nextTick()
  expect(el.innerHTML).toBe('<section><b>x</b><i>y</i><!----><p>z</p></section>')
})

test('mounts a Fragment with an expression child and updates it', async () => {
  // <section><Fragment>{name.value}</Fragment></section>: the child compiles to a
  // template + setNodes block, wrapped in the fragment's render function
  const name = ref('Ann')
  const el = document.createElement('div')
  createVaporApp(
    defineVaporComponent(() => {
      const sec = template('<section>')()
      setInsertionState(sec as ParentNode)
      createComponent(Fragment, null, () => setNodes(template(' ')(), () => name.value), true)
      return sec
    }),
  ).mount(el)
  await nextTick()
  expect(el.innerHTML).toBe('<section>Ann</section>')
  name.value = 'Bob'
  await nextTick()
  expect(el.innerHTML).toBe('<section>Bob</section>')
})

test('mounts a Fragment mixing static and dynamic children', async () => {
  // <section><Fragment><b>x</b>{name.value}<i>y</i></Fragment></section>
  const name = ref('Ann')
  const el = document.createElement('div')
  createVaporApp(
    defineVaporComponent(() => {
      const sec = template('<section>')()
      setInsertionState(sec as ParentNode)
      createComponent(
        Fragment,
        null,
        () => {
          const b = template('<b>x</b>', 2)()
          const n = setNodes(template(' ')(), () => name.value)
          const i = template('<i>y</i>', 2)()
          return [b, n, i]
        },
        true,
      )
      return sec
    }),
  ).mount(el)
  await nextTick()
  expect(el.innerHTML).toBe('<section><b>x</b>Ann<i>y</i></section>')
})

test('hydrates a static Fragment range', async () => {
  const html = await ssrHtml(() =>
    createVNode('section', null, [
      createVNode(Fragment, null, [createVNode('b', null, 'x'), createVNode('i', null, 'y')]),
    ]),
  )
  expect(html).toBe('<section><!--[--><b>x</b><i>y</i><!--]--></section>')
  const container = document.createElement('div')
  container.innerHTML = html
  const b = container.querySelector('b')
  const i = container.querySelector('i')
  createVaporSSRApp(
    defineVaporComponent(() => {
      const sec = template('<section>')()
      setInsertionState(sec as ParentNode)
      createComponent(
        Fragment,
        null,
        () => {
          const _b = template('<b>x</b>', 2)()
          const _i = template('<i>y</i>', 2)()
          return [_b, _i]
        },
        true,
      )
      return sec
    }),
  ).mount(container)
  await nextTick()
  expect(container.innerHTML).toBe(html)
  expect(container.querySelector('b')).toBe(b)
  expect(container.querySelector('i')).toBe(i)
})

test('hydrates a Fragment with an expression child and updates it', async () => {
  // <section><Fragment>{name.value}</Fragment></section>
  const name = ref('Ann')
  const html = await ssrHtml(() =>
    createVNode('section', null, [createVNode(Fragment, null, [name.value])]),
  )
  expect(html).toBe('<section><!--[-->Ann<!--]--></section>')
  const container = document.createElement('div')
  container.innerHTML = html
  const textNode = container.querySelector('section')!.firstChild!.nextSibling
  createVaporSSRApp(
    defineVaporComponent(() => {
      const sec = template('<section>')()
      setInsertionState(sec as ParentNode)
      createComponent(Fragment, null, () => setNodes(template(' ')(), () => name.value), true)
      return sec
    }),
  ).mount(container)
  await nextTick()
  expect(container.innerHTML).toBe('<section><!--[-->Ann<!--]--></section>')
  name.value = 'Bob'
  await nextTick()
  expect(container.innerHTML).toBe('<section><!--[-->Bob<!--]--></section>')
  expect(container.querySelector('section')!.firstChild!.nextSibling).toBe(textNode)
})

test('hydrates a Fragment with an expression child and a sibling after it', async () => {
  // <section><Fragment>{name.value}</Fragment><p>z</p></section>
  const name = ref('Ann')
  const html = await ssrHtml(() =>
    createVNode('section', null, [
      createVNode(Fragment, null, [name.value]),
      createVNode('p', null, 'z'),
    ]),
  )
  expect(html).toBe('<section><!--[-->Ann<!--]--><p>z</p></section>')
  const container = document.createElement('div')
  container.innerHTML = html
  createVaporSSRApp(
    defineVaporComponent(() => {
      const sec = template('<section><!><p>z', 1)()
      const anchor = child(sec as ParentNode)!
      setInsertionState(sec as ParentNode, anchor)
      createComponent(Fragment, null, () => setNodes(template(' ')(), () => name.value), true)
      return sec
    }),
  ).mount(container)
  await nextTick()
  expect(container.innerHTML).toBe('<section><!--[-->Ann<!--]--><p>z</p></section>')
  name.value = 'Bob'
  await nextTick()
  expect(container.innerHTML).toBe('<section><!--[-->Bob<!--]--><p>z</p></section>')
})

test('hydrates a Fragment with a static sibling after it', async () => {
  const html = await ssrHtml(() =>
    createVNode('section', null, [
      createVNode(Fragment, null, [createVNode('b', null, 'x'), createVNode('i', null, 'y')]),
      createVNode('p', null, 'z'),
    ]),
  )
  const container = document.createElement('div')
  container.innerHTML = html
  createVaporSSRApp(
    defineVaporComponent(() => {
      const sec = template('<section><!><p>z', 1)()
      const anchor = child(sec as ParentNode)!
      setInsertionState(sec as ParentNode, anchor)
      createComponent(
        Fragment,
        null,
        () => {
          const _b = template('<b>x</b>', 2)()
          const _i = template('<i>y</i>', 2)()
          return [_b, _i]
        },
        true,
      )
      return sec
    }),
  ).mount(container)
  await nextTick()
  expect(container.innerHTML).toBe('<section><!--[--><b>x</b><i>y</i><!--]--><p>z</p></section>')
})

test('mounts and hydrates a root-level Fragment', async () => {
  const make = () =>
    createComponent(
      Fragment,
      null,
      () => {
        const b = template('<b>x</b>', 2)()
        const i = template('<i>y</i>', 2)()
        return [b, i]
      },
      true,
    ) as any

  const el = document.createElement('div')
  createVaporApp(defineVaporComponent(make)).mount(el)
  await nextTick()
  expect(el.innerHTML).toBe('<b>x</b><i>y</i>')

  const html = await ssrHtml(() =>
    createVNode(Fragment, null, [createVNode('b', null, 'x'), createVNode('i', null, 'y')]),
  )
  expect(html).toBe('<!--[--><b>x</b><i>y</i><!--]-->')
  const container = document.createElement('div')
  container.innerHTML = html
  createVaporSSRApp(defineVaporComponent(make)).mount(container)
  await nextTick()
  expect(container.innerHTML).toBe(html)
})

test('mounts and hydrates a Fragment with a text run', async () => {
  // <section><Fragment>{a.value} {b.value}</Fragment></section>
  const a = ref('A')
  const b = ref('B')
  const make = () => {
    const sec = template('<section>')()
    setInsertionState(sec as ParentNode)
    createComponent(
      Fragment,
      null,
      () =>
        setNodes(
          template(' ')(),
          () => a.value,
          ' ',
          () => b.value,
        ),
      true,
    )
    return sec
  }

  const el = document.createElement('div')
  createVaporApp(defineVaporComponent(make)).mount(el)
  await nextTick()
  expect(el.innerHTML).toBe('<section>A B</section>')
  a.value = 'AA'
  await nextTick()
  expect(el.innerHTML).toBe('<section>AA B</section>')

  const html = await ssrHtml(() =>
    createVNode('section', null, [createVNode(Fragment, null, [a.value, ' ', b.value])]),
  )
  expect(html).toBe('<section><!--[-->AA B<!--]--></section>')
  const container = document.createElement('div')
  container.innerHTML = html
  createVaporSSRApp(defineVaporComponent(make)).mount(container)
  await nextTick()
  expect(container.innerHTML).toBe('<section><!--[-->AA B<!--]--></section>')
  a.value = 'AAA'
  await nextTick()
  expect(container.innerHTML).toBe('<section><!--[-->AAA B<!--]--></section>')
})

test('mounts and hydrates a Fragment mixing static and dynamic children', async () => {
  // <section><Fragment><b>x</b>{name.value}<i>y</i></Fragment></section>
  const name = ref('Ann')
  const make = () => {
    const sec = template('<section>')()
    setInsertionState(sec as ParentNode)
    createComponent(
      Fragment,
      null,
      () => {
        const b = template('<b>x</b>', 2)()
        const n = setNodes(template(' ')(), () => name.value)
        const i = template('<i>y</i>', 2)()
        return [b, n, i]
      },
      true,
    )
    return sec
  }

  const el = document.createElement('div')
  createVaporApp(defineVaporComponent(make)).mount(el)
  await nextTick()
  expect(el.innerHTML).toBe('<section><b>x</b>Ann<i>y</i></section>')

  const html = await ssrHtml(() =>
    createVNode('section', null, [
      createVNode(Fragment, null, [
        createVNode('b', null, 'x'),
        name.value,
        createVNode('i', null, 'y'),
      ]),
    ]),
  )
  expect(html).toBe('<section><!--[--><b>x</b>Ann<i>y</i><!--]--></section>')
  const container = document.createElement('div')
  container.innerHTML = html
  createVaporSSRApp(defineVaporComponent(make)).mount(container)
  await nextTick()
  expect(container.innerHTML).toBe('<section><!--[--><b>x</b>Ann<i>y</i><!--]--></section>')
  name.value = 'Bob'
  await nextTick()
  expect(container.innerHTML).toBe('<section><!--[--><b>x</b>Bob<i>y</i><!--]--></section>')
})

test('mounts and hydrates a Fragment with a multi-value text run among static siblings', async () => {
  // <section><Fragment><b>x</b>{a.value} {b.value}<i>y</i></Fragment></section>
  const a = ref('A')
  const b = ref('B')
  const make = () => {
    const sec = template('<section>')()
    setInsertionState(sec as ParentNode)
    createComponent(
      Fragment,
      null,
      () => {
        const first = template('<b>x</b>', 2)()
        const run = setNodes(
          template(' ')(),
          () => a.value,
          ' ',
          () => b.value,
        )
        const last = template('<i>y</i>', 2)()
        return [first, run, last]
      },
      true,
    )
    return sec
  }

  const el = document.createElement('div')
  createVaporApp(defineVaporComponent(make)).mount(el)
  await nextTick()
  expect(el.innerHTML).toBe('<section><b>x</b>A B<i>y</i></section>')
  a.value = 'AA'
  await nextTick()
  expect(el.innerHTML).toBe('<section><b>x</b>AA B<i>y</i></section>')

  const html = await ssrHtml(() =>
    createVNode('section', null, [
      createVNode(Fragment, null, [
        createVNode('b', null, 'x'),
        a.value,
        ' ',
        b.value,
        createVNode('i', null, 'y'),
      ]),
    ]),
  )
  expect(html).toBe('<section><!--[--><b>x</b>AA B<i>y</i><!--]--></section>')
  const container = document.createElement('div')
  container.innerHTML = html
  createVaporSSRApp(defineVaporComponent(make)).mount(container)
  await nextTick()
  expect(container.innerHTML).toBe('<section><!--[--><b>x</b>AA B<i>y</i><!--]--></section>')
  a.value = 'AAA'
  await nextTick()
  expect(container.innerHTML).toBe('<section><!--[--><b>x</b>AAA B<i>y</i><!--]--></section>')
})

test('mounts and hydrates nested Fragments', async () => {
  const make = () => {
    const sec = template('<section>')()
    setInsertionState(sec as ParentNode)
    createComponent(
      Fragment,
      null,
      () => {
        const inner = createComponent(
          Fragment,
          null,
          () => {
            const b = template('<b>x</b>', 2)()
            const i = template('<i>y</i>', 2)()
            return [b, i]
          },
          true,
        )
        const p = template('<p>z</p>', 2)()
        return [inner, p]
      },
      true,
    )
    return sec
  }

  const el = document.createElement('div')
  createVaporApp(defineVaporComponent(make)).mount(el)
  await nextTick()
  expect(el.innerHTML).toBe('<section><b>x</b><i>y</i><p>z</p></section>')

  const html = await ssrHtml(() =>
    createVNode('section', null, [
      createVNode(Fragment, null, [
        createVNode(Fragment, null, [createVNode('b', null, 'x'), createVNode('i', null, 'y')]),
        createVNode('p', null, 'z'),
      ]),
    ]),
  )
  expect(html).toBe('<section><!--[--><!--[--><b>x</b><i>y</i><!--]--><p>z</p><!--]--></section>')
  const container = document.createElement('div')
  container.innerHTML = html
  createVaporSSRApp(defineVaporComponent(make)).mount(container)
  await nextTick()
  expect(container.innerHTML).toBe(html)
})

test('mounts and hydrates a Fragment with a conditional child', async () => {
  // <section><Fragment><b>x</b>{cond.value ? <i>y</i> : <u>z</u>}</Fragment></section>
  // The conditional compiles to a dynamic `createIf` with a deferred anchor, so no
  // anchor comment is created until a branch switch needs it.
  const cond = ref(true)
  const make = () => {
    const sec = template('<section>')()
    setInsertionState(sec as ParentNode)
    createComponent(
      Fragment,
      null,
      () => {
        const b = template('<b>x</b>', 2)()
        const branch = createIf(
          () => (cond.value ? 0 : 1),
          (_i) => (_i === 0 ? template('<i>y</i>', 2)() : template('<u>z</u>', 2)()),
          10,
          3,
        )
        return [b, branch]
      },
      true,
    )
    return sec
  }

  const el = document.createElement('div')
  createVaporApp(defineVaporComponent(make)).mount(el)
  await nextTick()
  expect(el.innerHTML).toBe('<section><b>x</b><i>y</i></section>')
  cond.value = false
  await nextTick()
  expect(el.innerHTML).toBe('<section><b>x</b><u>z</u><!--if--></section>')

  const html = await ssrHtml(() =>
    createVNode('section', null, [
      createVNode(Fragment, null, [
        createVNode('b', null, 'x'),
        cond.value ? createVNode('i', null, 'y') : createVNode('u', null, 'z'),
      ]),
    ]),
  )
  expect(html).toBe('<section><!--[--><b>x</b><u>z</u><!--]--></section>')
  const container = document.createElement('div')
  container.innerHTML = html
  createVaporSSRApp(defineVaporComponent(make)).mount(container)
  await nextTick()
  expect(container.innerHTML).toBe('<section><!--[--><b>x</b><u>z</u><!--]--></section>')
  cond.value = true
  await nextTick()
  expect(container.innerHTML).toBe('<section><!--[--><b>x</b><i>y</i><!--if--><!--]--></section>')
})

test('mounts and hydrates a Fragment with a mapped list child', async () => {
  // <section><Fragment>{list.value.map((item) => <b>{item}</b>)}</Fragment></section>
  const list = ref(['a', 'b'])
  const make = () => {
    const sec = template('<section>')()
    setInsertionState(sec as ParentNode)
    createComponent(
      Fragment,
      null,
      () =>
        setNodes(template(' ')(), () =>
          list.value.map((item) => {
            const b = template('<b> ', 1)()
            const x = child(b as ParentNode) || txt(b as ParentNode)
            setNodes(x, () => item)
            return b
          }),
        ),
      true,
    )
    return sec
  }

  const el = document.createElement('div')
  createVaporApp(defineVaporComponent(make)).mount(el)
  await nextTick()
  expect(el.innerHTML).toBe('<section><b>a</b><b>b</b></section>')
  list.value = ['x', 'y']
  await nextTick()
  expect(el.innerHTML).toBe('<section><b>x</b><b>y</b></section>')
  list.value = ['a', 'b']
  await nextTick()

  const html = await ssrHtml(() =>
    createVNode('section', null, [
      createVNode(
        Fragment,
        null,
        list.value.map((item) => createVNode('b', null, item)),
      ),
    ]),
  )
  expect(html).toBe('<section><!--[--><b>a</b><b>b</b><!--]--></section>')
  const container = document.createElement('div')
  container.innerHTML = html
  createVaporSSRApp(defineVaporComponent(make)).mount(container)
  await nextTick()
  expect(container.innerHTML).toBe('<section><!--[--><b>a</b><b>b</b><!--]--></section>')
  list.value = ['x', 'y']
  await nextTick()
  expect(container.innerHTML).toBe('<section><!--[--><b>x</b><b>y</b><!--]--></section>')
})

test('mounts and hydrates a Fragment with a mapped list among static siblings', async () => {
  // <section><Fragment><b>x</b>{list.value.map((item) => <i>{item}</i>)}<u>z</u></Fragment></section>
  const list = ref(['a', 'b'])
  const make = () => {
    const sec = template('<section>')()
    setInsertionState(sec as ParentNode)
    createComponent(
      Fragment,
      null,
      () => {
        const b = template('<b>x</b>', 2)()
        const mapped = setNodes(template(' ')(), () =>
          list.value.map((item) => {
            const i = template('<i> ', 1)()
            const x = child(i as ParentNode) || txt(i as ParentNode)
            setNodes(x, () => item)
            return i
          }),
        )
        const u = template('<u>z</u>', 2)()
        return [b, mapped, u]
      },
      true,
    )
    return sec
  }

  const el = document.createElement('div')
  createVaporApp(defineVaporComponent(make)).mount(el)
  await nextTick()
  expect(el.innerHTML).toBe('<section><b>x</b><i>a</i><i>b</i><u>z</u></section>')
  list.value = ['x', 'y']
  await nextTick()
  expect(el.innerHTML).toBe('<section><b>x</b><i>x</i><i>y</i><u>z</u></section>')
  list.value = ['a', 'b']
  await nextTick()

  const html = await ssrHtml(() =>
    createVNode('section', null, [
      createVNode(Fragment, null, [
        createVNode('b', null, 'x'),
        ...list.value.map((item) => createVNode('i', null, item)),
        createVNode('u', null, 'z'),
      ]),
    ]),
  )
  expect(html).toBe('<section><!--[--><b>x</b><i>a</i><i>b</i><u>z</u><!--]--></section>')
  const container = document.createElement('div')
  container.innerHTML = html
  createVaporSSRApp(defineVaporComponent(make)).mount(container)
  await nextTick()
  expect(container.innerHTML).toBe(
    '<section><!--[--><b>x</b><i>a</i><i>b</i><u>z</u><!--]--></section>',
  )
  list.value = ['x', 'y']
  await nextTick()
  expect(container.innerHTML).toBe(
    '<section><!--[--><b>x</b><i>x</i><i>y</i><u>z</u><!--]--></section>',
  )
})

test('mounts and hydrates sibling Fragments', async () => {
  // <section><Fragment><b>x</b></Fragment><Fragment><i>y</i></Fragment></section>
  const make = () => {
    const sec = template('<section>')()
    setInsertionState(sec as ParentNode)
    createComponent(
      Fragment,
      null,
      () => {
        const b = template('<b>x</b>', 2)()
        return b
      },
      true,
    )
    setInsertionState(sec as ParentNode, 1)
    createComponent(
      Fragment,
      null,
      () => {
        const i = template('<i>y</i>', 2)()
        return i
      },
      true,
    )
    return sec
  }

  const el = document.createElement('div')
  createVaporApp(defineVaporComponent(make)).mount(el)
  await nextTick()
  expect(el.innerHTML).toBe('<section><b>x</b><i>y</i></section>')

  const html = await ssrHtml(() =>
    createVNode('section', null, [
      createVNode(Fragment, null, [createVNode('b', null, 'x')]),
      createVNode(Fragment, null, [createVNode('i', null, 'y')]),
    ]),
  )
  expect(html).toBe('<section><!--[--><b>x</b><!--]--><!--[--><i>y</i><!--]--></section>')
  const container = document.createElement('div')
  container.innerHTML = html
  createVaporSSRApp(defineVaporComponent(make)).mount(container)
  await nextTick()
  expect(container.innerHTML).toBe(html)
})

test('mounts an empty Fragment', async () => {
  // <section><Fragment /></section>
  const el = document.createElement('div')
  createVaporApp(
    defineVaporComponent(() => {
      const sec = template('<section>')()
      setInsertionState(sec as ParentNode)
      createComponent(Fragment, null, null, true)
      return sec
    }),
  ).mount(el)
  await nextTick()
  expect(el.innerHTML).toBe('<section></section>')
})

test('hydrates an empty Fragment range', async () => {
  const html = await ssrHtml(() => createVNode('section', null, [createVNode(Fragment, null, [])]))
  expect(html).toBe('<section><!--[--><!--]--></section>')
  const container = document.createElement('div')
  container.innerHTML = html
  createVaporSSRApp(
    defineVaporComponent(() => {
      const sec = template('<section>')()
      setInsertionState(sec as ParentNode)
      createComponent(Fragment, null, null, true)
      return sec
    }),
  ).mount(container)
  await nextTick()
  expect(container.innerHTML).toBe('<section><!--[--><!--]--></section>')
})
