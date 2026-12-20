// @vitest-environment happy-dom
import { createComponentWithFallback, createVaporApp, insert, nextTick, ref, template } from 'vue'
import { expect, test } from 'vite-plus/test'
import { defineVaporComponent, setNodes } from '../src/vapor'

// The compiler pairs every expression container with a blank text node in the template
// (`_template("<div> ", 1)`) and hands it to `setNodes` as the insertion anchor.
// `normalizeBlock` reuses it as its *write target* when the value is text; any other value
// kind is inserted before it, which used to leave the placeholder behind as a stray space.

const anchorIn = (parent: HTMLElement) => {
  const anchor = document.createTextNode(' ')
  parent.append(anchor)
  return anchor
}

test('setNodes drops the placeholder when it inserts a node', () => {
  const parent = document.createElement('div')
  const anchor = anchorIn(parent)

  setNodes(anchor, document.createElement('span'))

  expect(parent.innerHTML).toBe('<span></span>')
})

test('setNodes drops the placeholder for an array value', () => {
  const parent = document.createElement('div')

  setNodes(anchorIn(parent), [document.createElement('span'), document.createElement('b')])

  expect(parent.innerHTML).toBe('<span></span><b></b>')
})

// The anchor must survive: it is the insertion point later updates reuse, so the fix may
// clear its text but never remove it.
test('setNodes keeps the anchor in place after consuming the placeholder', () => {
  const parent = document.createElement('div')
  const anchor = anchorIn(parent)

  setNodes(anchor, document.createElement('span'))

  expect(parent.lastChild).toBe(anchor)
  expect(anchor.textContent).toBe('')
})

// The other half of the contract: a text value *is* written into the anchor, so its
// content must be left alone — this is why the clear is conditional.
test('setNodes writes into the anchor when the last value is text', () => {
  const parent = document.createElement('div')
  const anchor = anchorIn(parent)

  setNodes(anchor, 'abc')

  expect(parent.innerHTML).toBe('abc')
  expect(parent.firstChild).toBe(anchor)
})

test('setNodes writes into the anchor for a number and for nullish values', () => {
  const numberParent = document.createElement('div')
  const numberAnchor = anchorIn(numberParent)
  setNodes(numberAnchor, 123)
  expect(numberParent.innerHTML).toBe('123')

  const nullParent = document.createElement('div')
  const nullAnchor = anchorIn(nullParent)
  setNodes(nullAnchor, null)
  expect(nullParent.innerHTML).toBe('')
  expect(nullParent.firstChild).toBe(nullAnchor)
})

// `<div>a{...}b</div>` compiles to `_setNodes(anchor, "a", node, "b")`: only the *last*
// value receives the anchor, so the trailing text lands in it and the placeholder must be
// preserved. This test also pins that invariant — `setNodes` reads the anchor back out of
// the last result rather than searching, so handing it to every value fails here.
test('setNodes keeps the anchor when a trailing text value writes into it', () => {
  const parent = document.createElement('div')
  const anchor = anchorIn(parent)

  setNodes(anchor, 'a', document.createElement('b'), 'b')

  expect(parent.innerHTML).toBe('a<b></b>b')
  expect(parent.lastChild).toBe(anchor)
  expect(anchor.textContent).toBe('b')
})

// A run that is a component's children or a fragment's own root is built before anything
// has inserted it: `const _n0 = _setNodes(_t0(), ...)`. The values cannot be placed beside
// a node with no parent, so the call hands back the block to insert instead.
test('setNodes returns the anchor alone when the run is text', () => {
  const anchor = document.createTextNode(' ')

  expect(setNodes(anchor, 'a')).toBe(anchor)
  expect(anchor.textContent).toBe('a')
})

test('setNodes returns a fragment carrying the nodes a detached run resolved', () => {
  const anchor = document.createTextNode(' ')
  const block = setNodes(anchor, 'a', document.createElement('b'), 'c')

  const parent = document.createElement('div')
  insert(block, parent, null)

  expect(parent.innerHTML).toBe('a<b></b>c')
  expect(parent.lastChild).toBe(anchor)
})

// `<Foo>{items.map(...)}</Foo>`: the run is the slot's whole block, so nothing has inserted
// its anchor when `setNodes` runs. The nodes it resolved have to reach the page through the
// block, and a later update has to patch them in place.
test('a detached run of nodes renders on mount and updates in place', async () => {
  const items = ref([1, 2])
  const blank = template(' ')
  const row = template('<li> ')
  const Foo = defineVaporComponent((_props: any, ctx: any) => ctx.slots.default!())

  const container = document.createElement('div')
  createVaporApp(
    defineVaporComponent(
      () =>
        createComponentWithFallback(
          Foo,
          null,
          () =>
            setNodes(blank() as Node, () =>
              items.value.map((id) => {
                const li = row()
                setNodes((li as ParentNode).firstChild as Node, id)
                return li
              }),
            ),
          true,
        ) as any,
    ),
  ).mount(container)
  await nextTick()
  expect(container.innerHTML).toBe('<li>1</li><li>2</li>')

  items.value = [3]
  await nextTick()
  expect(container.innerHTML).toBe('<li>3</li>')
})

// `<Foo>a{x}b</Foo>` compiles to a slot with no `_: 1`: a text run's block is the template's
// own text node, which never changes identity, so the outlet skips the slot fragment it
// keeps for a slot that has no stable root. The content still has to reach the page and
// still has to update in place.
test('a text run as a stable slot root renders and updates', async () => {
  const x = ref('X')
  const blank = template(' ')
  const Foo = defineVaporComponent((_props: any, ctx: any) => ctx.slots.default!())

  const container = document.createElement('div')
  createVaporApp(
    defineVaporComponent(
      () =>
        createComponentWithFallback(
          Foo,
          null,
          () => setNodes(blank() as Node, 'a', () => x.value, 'b'),
          true,
        ) as any,
    ),
  ).mount(container)
  await nextTick()
  expect(container.innerHTML).toBe('aXb')

  x.value = 'Y'
  await nextTick()
  expect(container.innerHTML).toBe('aYb')
})
