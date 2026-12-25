import {
  EffectScope,
  Fragment,
  getCurrentInstance,
  useAttrs,
  renderList,
  shallowRef,
  type Block,
  type ComponentObjectPropsOptions,
  type ComponentTypeEmits,
  type DefineVaporComponent,
  type DefineVaporSetupFnComponent,
  type EmitFn,
  type EmitsOptions,
  type ExtractPropTypes,
  type ShallowRef,
  type VaporComponent,
  type VaporComponentOptions,
  type VaporRenderResult,
  type VaporSlot,
} from 'vue'
import * as Vue from 'vue'
import type { EmitFnToEmits, ExposedToProps, NodeChild, SlotsToProps } from './types'

// component

/*@__NO_SIDE_EFFECTS__*/
export function defineVaporSSRComponent(
  comp: VaporComponent,
  extraOptions: VaporComponent,
): VaporComponent {
  if (typeof comp === 'function') {
    return Object.assign({ name: comp.name }, extraOptions, {
      setup(props: any, ctx: any) {
        // @ts-ignore
        const result = comp(props, ctx)
        return () => result
      },
      __vapor: true,
    })
  }
  const setup = comp.setup
  if (setup) {
    comp.setup = (props, ctx) => {
      const result = setup(props, ctx)
      return () => result
    }
  }
  comp.__vapor = true
  return comp
}

/**
 * Wraps a function component so that it can be hot updated in place.
 *
 * Vue patches an update only through `render` (`rerender` replaces it, `reload`
 * copies properties), while a mount calls the component itself, so the wrapper
 * has to stay a forwarder reading `render.__hmrImpl` — the one property both
 * update paths replace. `impl` alone would keep running the old body.
 *
 * Vapor calls `render(state, props)` but mounts the component as
 * `(props, instance)`, so the render adapter rebuilds the mount signature,
 * reading the instance from `currentInstance`.
 *
 * The component declares exactly two named parameters — Vue passes `null`
 * instead of the context when a function component declares fewer than two
 * (`render.length > 1`) — plus a rest tail, because the compiler wraps by name
 * convention and a wrapped binding may be an ordinary function (e.g. a hook)
 * called with more arguments than a component's `(props, instance)`.
 */
/*@__NO_SIDE_EFFECTS__*/
export function defineVaporHmrComponent(impl: (...args: any[]) => any) {
  const component: any = (props: any, instance: any, ...rest: any[]) =>
    component.render.__hmrImpl(props, instance, ...rest)
  component.render = (_state: any, props: any) =>
    // @ts-ignore `currentInstance` is not part of vue's public types, runtime
    // vapor keeps the instance being rendered on it
    component(props, Vue.currentInstance)
  component.render.__hmrImpl = impl
  return component
}

type Tail<T extends any[]> = T extends [any, ...infer R] ? R : never

export const createComponent = (
  type: VaporComponent | typeof Fragment | string,
  ...args: Tail<Parameters<typeof Vue.createComponentWithFallback>>
) => {
  if (type === Fragment) {
    return createFragmentBlock(args[1])
  }
  return Vue.createComponentWithFallback(
    createProxyComponent(Vue.resolveDynamicComponent(type) as VaporComponent),
    ...args,
  )
}

const proxyCache = new WeakMap()
export function createProxyComponent(type: VaporComponent, normalizeNode?: (node: any) => Block) {
  if (typeof type === 'function') {
    const existing = proxyCache.get(type)
    if (existing) return existing

    // @ts-ignore
    const i = Vue.currentInstance || getCurrentInstance()
    const proxy = new Proxy(type, {
      apply(target, ctx, args) {
        // @ts-ignore
        if (typeof target.__setup === 'function') {
          // @ts-ignore
          target.__setup.apply(ctx, args)
        }
        const node = Reflect.apply(target, ctx, args)
        return normalizeNode ? normalizeNode(node) : node
      },
      get(target, p, receiver) {
        const result = Reflect.get(target, p, receiver)
        if (p === '__vapor' && result === undefined && i && i.appContext.vapor) {
          return true
        }
        return result
      },
    })
    proxyCache.set(type, proxy)
    return proxy
  }
  return type
}

// block

export function normalizeNode(node: NodeChild): Block {
  if (node == null || typeof node === 'boolean') {
    return document.createComment('')
  } else if (Array.isArray(node) && node.length) {
    return node.map(normalizeNode)
  } else if (isBlock(node)) {
    return node
  } else if (typeof node === 'function') {
    return createNodes([node], undefined, true)[0]
  } else if (isHydrating()) {
    // strings and numbers. The server wrote the run as one text node, so a fresh
    // `createTextNode` would be a second copy beside it and the server's node would be
    // trimmed as stale — which is how `h('div', null, 'text')` lost its content. A blank
    // `template` takes the node the hydration cursor points at instead, and that is the
    // server's text.
    const anchor = Vue.template(' ')()
    anchor.textContent = String(node)
    return anchor
  } else {
    // strings and numbers
    return document.createTextNode(String(node))
  }
}

export function isBlock(val: NonNullable<unknown>): val is Block {
  return (
    val instanceof Node || Array.isArray(val) || Vue.isVaporComponent(val) || Vue.isFragment(val)
  )
}

// node

function createFragment(nodes: Block, anchor: Node | undefined = document.createTextNode('')) {
  const frag = new Vue.VaporFragment(nodes)
  frag.anchor = anchor
  return frag
}

function normalizeBlock(node: any, anchor?: Node, processFunction = false): Block {
  if (node instanceof Node || Vue.isFragment(node)) {
    return node
  } else if (Vue.isVaporComponent(node)) {
    return createFragment(node, anchor)
  } else if (Array.isArray(node)) {
    return createFragment(
      node.map((i) => normalizeBlock(i, undefined, processFunction)),
      anchor,
    )
  } else if (processFunction && typeof node === 'function') {
    return createNodes([node], anchor, true)[0]
  } else {
    const result = node == null || typeof node === 'boolean' ? '' : String(node)
    // Only a node that can hold text is a write target. A comment is a marker, not a slot:
    // `textContent` on one does nothing, so the run would vanish instead of rendering.
    if (anchor && anchor.nodeType !== 8) {
      anchor.textContent = result
      return anchor
    } else {
      return document.createTextNode(result)
    }
  }
}

function createNode(
  current: Block | undefined,
  value: any,
  anchor?: Node,
  processFunction = false,
) {
  anchor = anchor || (current instanceof Node && current.nodeType === 3 ? current : undefined)
  const node = normalizeBlock(value, anchor, processFunction)
  if (current) {
    if (Vue.isFragment(current)) {
      if (current.anchor && current.anchor.parentNode) {
        Vue.remove(current.nodes, current.anchor.parentNode)
        Vue.insert(node, current.anchor.parentNode, current.anchor)
        if (!anchor) current.anchor.parentNode.removeChild(current.anchor)
        // @ts-ignore
        if (current.scope) current.scope.stop()
      }
    } else if (current instanceof Node) {
      if (current.nodeType === 3 && (!(node instanceof Node) || node.nodeType !== 3)) {
        current.textContent = ''
      }
      if (Vue.isFragment(node) && current.parentNode) {
        Vue.insert(node, current.parentNode, current)
        if (!anchor || current.nodeType !== 3) {
          current.parentNode.removeChild(current)
        }
      } else if (node instanceof Node) {
        if (current.nodeType === 3 && node.nodeType === 3) {
          current.textContent = node.textContent
          return current
        } else if (current.parentNode) {
          current.parentNode.replaceChild(node, current)
        }
      }
    }
  }
  return node
}

function createNodes(values: any[] = [], _anchor?: Node, processFunction = false) {
  const nodes: Block[] = []
  const scopes: EffectScope[] = []
  for (const [index, value] of values.entries()) {
    // The anchor is a write target for the last value only — `setNodes` reads it back
    // from the last result.
    const anchor = index === values.length - 1 ? _anchor : undefined
    if (typeof value === 'function') {
      // Only the first run of the effect can be part of hydration; later runs are updates
      // and always use the plain create path.
      let initialHydrating = !!anchor && isHydrating()
      Vue.renderEffect(() => {
        if (scopes[index]) scopes[index].stop()
        scopes[index] = new EffectScope()
        nodes[index] = scopes[index].run(() => {
          const hydrating = initialHydrating
          initialHydrating = false
          // A value that builds its block with `template()` has to know where the block
          // will land while hydrating. The surrounding render left its own state behind —
          // a slot runs inside the component that renders it, so that state points at the
          // component's root, and the block would claim a node there instead of the one
          // beside this anchor.
          if (hydrating) Vue.setInsertionState(anchor!.parentNode!, anchor)
          return createNode(
            nodes[index],
            hydrating ? inHydratingBlock(() => value()) : value(),
            anchor,
            processFunction,
          )
        })!
      })
    } else {
      nodes[index] = createNode(nodes[index], value, anchor, processFunction)
    }
  }
  return nodes
}

export function setNodes(anchor: Node, ...values: any[]): Block {
  const hydrating = isHydrating()
  if (hydrating) {
    // A server range is one logical child — `locateUnitEnd` steps over `<!--[-->`…`<!--]-->`
    // as a single unit — so an element the server wrapped hands this block the range's open
    // comment as its anchor, and the values would land beside the range instead of in it.
    // The range is this block's own server render: the values replace what it holds, and the
    // markers stay so the parent's hydration cursor keeps its place.
    const range = values.length === 1 ? rangeOf(anchor) : null
    if (range) {
      const [open, close] = range
      const parent = open.parentNode!
      const inner: Node[] = []
      for (let node = open.nextSibling; node && node !== close; node = node.nextSibling) {
        inner.push(node)
      }
      // The block hydrates against what the server wrote: naming the first node the range
      // holds lets `template()` adopt it instead of building a copy beside it. Whatever the
      // block did not take was the server's stale content, and it goes.
      Vue.setInsertionState(parent, inner[0] ?? close)
      openRanges.push({ parent, open, close })
      let nodes: Block[]
      try {
        nodes = inHydratingBlock(() => createNodes(values))
      } finally {
        openRanges.pop()
      }
      const claimed = new Set(nodes.flatMap((value) => blockNodes(value, true)))
      for (const node of inner) {
        if (!claimed.has(node) && node.parentNode === parent) parent.removeChild(node)
      }
      for (const value of nodes) insertBlock(value, parent, close)
      return nodes.length === 1 ? nodes[0] : nodes
    }
    // A node anchor means the server rendered a node at this position instead of text.
    // The value may be the block that node is (an element or a fragment range), or text
    // that the server omitted — evaluating the values against the anchor tells the two
    // apart without assuming the node is the run's own render.
    if (values.length === 1 && anchor && anchor.nodeType === 1 && typeof values[0] !== 'function') {
      adoptNodes(anchor, values[0])
      advanceInsertionState(anchor)
      return anchor
    }
    // Anything else: hydrate the values against the server's nodes one after another. The
    // anchor can be a server text node, a fresh blank text placeholder placed in front of the
    // server's first node, or a server element/comment the first value has to take over.
    if (anchor.parentNode && values.length) {
      return hydrateNodes(anchor, values)
    }
  }
  const nodes = createNodes(values, anchor)
  // The anchor is the template's blank text node. When the last value is text,
  // `normalizeBlock` reuses it as the write target and it comes back already holding the
  // content; otherwise the values are inserted *before* it and the placeholder would
  // survive as a stray space. Reading the last result rather than searching assumes
  // `createNodes` hands the anchor to the last value only — the two move together.
  if (nodes[nodes.length - 1] !== anchor) anchor.textContent = ''
  const parent = anchor.parentNode
  if (!parent) {
    // Nothing has inserted the block yet — a text run that is a component's children or a
    // fragment's own root. The values it resolved cannot be placed beside the anchor, so
    // they travel with it: the fragment inserts the anchor and then them in front of it,
    // and a later update patches each of them in place as usual.
    const resolvedNodes = nodes.filter((value) => value !== anchor)
    return resolvedNodes.length ? createFragment(resolvedNodes, anchor) : anchor
  }
  if (hydrating) {
    // `insert` does nothing while hydrating, so a run of several values would keep only
    // the one that wrote into the anchor and drop the rest. Placing the node straight
    // into the DOM puts it beside the server's text, since on a mount this is the same
    // `insertBefore` the runtime would have done.
    //
    // One value can also resolve to a block of several nodes: a slot handed a plain value
    // builds its block with `createNodes`, which has no anchor to write into. None of those
    // nodes is the one to put beside the anchor, so they go in one by one — the ones
    // already on the page are the nodes `template()` adopted, and `insertBlock` leaves them.
    for (const node of nodes) {
      if (node !== anchor) insertBlock(node, parent, anchor)
    }
    advanceInsertionState(parent)
  } else {
    // One insert call for the whole run, as before: `Vue.insert` walks arrays/blocks,
    // handles transitions/teleports, and skips the anchor itself.
    Vue.insert(nodes, parent, anchor)
  }
  return anchor
}

/** A slot descriptor in the shape `createComponent` takes under `$`: a single named slot,
 * or a map when the children name their slots. */
type VaporSlotEntry = { name: string; fn: VaporSlot }

export function normalizeVaporSlots(slots: any): VaporSlotEntry | Map<string, { fn: VaporSlot }> {
  if (typeof slots === 'function') {
    return { name: 'default', fn: slots }
  } else if (Object.prototype.toString.call(slots) === '[object Object]' && !isBlock(slots)) {
    return new Map(Object.entries(slots).map(([name, fn]) => [name, { fn: fn as VaporSlot }]))
  } else {
    return {
      name: 'default',
      fn: () => createNodes([slots]),
    }
  }
}

// hydration
//
// Accessor overrides for JSX text runs.
//
// A text run in JSX can resolve to a block (a fragment range, an element) as well as text.
// While hydrating, runtime-vapor's `isText` hint (`child(n, true)`, `next(n, true)`, …)
// seeds a blank text node in front of a server node that is not text. That is right when
// the position really is a text node, but a run that renders a block hydrates the server
// node in place: the seeded placeholder would sit in front of it and shift the logical
// positions of the parent's following children. These overrides keep the signature and
// the hint's fallback — a blank text node when the server rendered nothing for the
// position — without the placeholder in front of a node the run is about to take over.

/** Insert a blank text node at the end of `parent` and point the locator cache at it. */
function seedBlankText(parent: Node, index?: number): Node {
  const text = document.createTextNode('')
  ;(parent as ParentNode).append(text)
  if (index !== undefined) {
    const locator = parent as unknown as { $llc?: Node; $lli?: number }
    locator.$llc = text
    locator.$lli = index
  }
  return text
}

export function child(node: ParentNode, isText?: boolean): Node {
  const located = Vue.child(node)
  if (located || !isText || !isHydrating()) return located as Node
  return seedBlankText(node, 0)
}

export function next(node: Node, isText?: boolean): Node {
  if (!isText) return Vue.next(node)
  // The locator index has to be read before `Vue.next`, which advances the cache while
  // hydrating. Outside hydration this is two cheap property reads.
  const parent = node.parentNode
  const locator = parent as unknown as { $llc?: Node; $lli?: number } | null
  const index = locator && locator.$llc === node ? (locator.$lli ?? 0) + 1 : undefined
  const located = Vue.next(node)
  if (located || !parent || !isHydrating()) return located as Node
  return seedBlankText(parent, index)
}

export function nthChild(node: ParentNode, index: number, isText?: boolean): Node {
  const located = Vue.nthChild(node, index)
  if (located || !isText || !isHydrating()) return located as Node
  return seedBlankText(node, index)
}

/**
 * `<Fragment>` compiles like a component: its children arrive as a render function (it has
 * no named slots). The fragment is not a component, though: it renders its children as a
 * block of their own, with no instance and no anchor node.
 *
 * `createIf`'s once multi-root path is the public way to build such a block. On mount it
 * inserts the nodes in place; while hydrating it claims the `<!--[-->`…`<!--]-->` range the
 * vdom server wrapped the fragment's children in and adopts the nodes inside it. The range
 * markers stay, so the parent's hydration cursor keeps its place.
 */
function createFragmentBlock(render: unknown): Block {
  let fn: () => any
  if (typeof render === 'function') {
    fn = render as () => any
  } else {
    // `h(Fragment, ...)` hands the children over as a slots object.
    const defaultSlot = (render as { default?: unknown } | null | undefined)?.default
    if (typeof defaultSlot !== 'function') return []
    fn = defaultSlot as () => any
  }
  // `createIf` flags: render once, and the block has several roots (a fragment range).
  // Its once path also inserts the block through the caller's insertion state on mount.
  return Vue.createIf(alwaysTrue, fn, undefined, 16 | 2) as Block
}

const alwaysTrue = () => true

/** Run `fn` as a hydrating block: while hydrating, the runtime locates the block through the
 * insertion state already set and lets every root the block creates walk the cursor on to the
 * next server node. Without it only the first `template()` of a value hydrates against the
 * located node: it consumes the insertion state, and the second root locates itself through
 * the component root and wraps the component in a range of its own.
 *
 * `createIf`'s once path (flags 16) is the public way into the runtime's `hydrateBlock`, which
 * also owns mismatch recovery for the block and restores hydration afterwards. */

function inHydratingBlock<T>(fn: () => T): T {
  return Vue.createIf(alwaysTrue, fn as () => Block, undefined, 16) as unknown as T
}

/** Hydrate a `setNodes` run against the server nodes at `anchor`.
 *
 * The values are the children the compiler emitted for this position, in order. Each one
 * claims the server node it renders: a text value takes over a server text node (or the
 * blank placeholder `resolveBlankTextTarget` created in front of a non-text node), and a
 * block value builds its `template()` against the next server node through insertion state.
 * A value that builds new nodes (or a fragment of several roots) leaves the cursor after
 * its last node, so the next value starts where the server continues.
 *
 * A value whose server render is a fragment range `<!--[-->`…`<!--]-->` (a vdom `Fragment`
 * that the vapor client renders as its children) hydrates inside that range: the markers
 * stay, the nested units are claimed by the value's roots, and the next value starts after
 * the range's close. */
function hydrateNodes(anchor: Node, values: any[]): Block {
  const parent = anchor.parentNode!
  // `resolveBlankTextTarget` puts a fresh empty text node in front of a server node that
  // is not text. It stands for text at this position; blocks hydrate against the server
  // node behind it, and it is dropped if no value takes it over.
  const placeholder = anchor.nodeType === 3 && (anchor as CharacterData).data === '' ? anchor : null
  let server: Node | null = placeholder ? anchor.nextSibling : anchor
  let placeholderUsed = false
  let inText = false
  // The runtime caches the logical index of the last child it located on the parent
  // (`$llc`/`$lli`). The lookup that produced the anchor left it pointing at the anchor (or
  // the blank placeholder seeded in front of it); remember that index so the cache can be
  // moved on to the next server unit once this run has consumed its own.
  const locator = parent as unknown as { $llc?: Node; $lli?: number }
  const runIndex = locator.$llc === anchor ? locator.$lli : undefined
  let lastUnit: Node | null = null

  // A blank template whose position follows an erased JSX fragment: the server wrapped the
  // fragment's static children in a range, which the compiler inlined into the parent
  // template. The range counts as one logical child while the template's children count as
  // several, so the runtime located this position past the end of the parent and appended
  // the placeholder after the server's node. The node right before it is the server's render
  // of this position: take it back so the values hydrate against it instead of beside it.
  if (placeholder && !server && hasRangeChild(parent)) {
    const previous = placeholder.previousSibling
    if (previous && (previous.nodeType === 3 || previous.nodeType === 1)) server = previous
  }

  const placeText = (raw: any): Node => {
    const empty = raw == null || typeof raw === 'boolean' || raw === ''
    // A server range at a text position wraps the server's text render (a vdom fragment
    // that the vapor client renders as plain text): drop the markers and continue with its
    // first inner node.
    if (server && server.parentNode === parent && server.nodeType === 8) {
      const range = rangeOf(server)
      if (range) {
        const [open, close] = range
        const firstInner = open.nextSibling
        const after = close.nextSibling
        parent.removeChild(open)
        parent.removeChild(close)
        if (placeholder && !placeholderUsed && placeholder.parentNode === parent) {
          parent.removeChild(placeholder)
          placeholderUsed = true
        }
        server = firstInner === close ? after : firstInner
        // The markers are gone: whatever the range held is the next server unit, and the
        // next text value starts a new group against it.
        inText = false
        if (locator.$llc === open || locator.$llc === placeholder) {
          locator.$llc = server ?? undefined
        }
      }
    }
    let node: Node
    if (
      server &&
      server.parentNode === parent &&
      server.nodeType === 8 &&
      (server as Comment).data === ''
    ) {
      // The server renders a value that produced nothing (or an empty string) as an empty
      // comment. It stands for this position: an empty value keeps it, a text value takes
      // its place, and the next server node is the one after it.
      const marker = server
      const next = nextLogical(marker)
      inText = false
      if (empty) {
        lastUnit = marker
        server = next
        return marker
      }
      node = document.createTextNode(String(raw))
      ;(marker as ChildNode).replaceWith(node)
      lastUnit = node
      server = next
      return node
    }
    if (!inText && server && server.parentNode === parent && server.nodeType === 3) {
      // The server merged a run of adjacent text into one node: the first text value of
      // the group takes it over, and the rest become siblings after it.
      node = server
      server = nextLogical(node)
    } else if (!inText && placeholder && !placeholderUsed) {
      node = placeholder
      placeholderUsed = true
    } else {
      node = document.createTextNode('')
      if (server && server.parentNode === parent) (server as ChildNode).before(node)
      else parent.append(node)
    }
    inText = true
    node.textContent = empty ? '' : String(raw)
    lastUnit = node
    return node
  }

  const placeBlock = (raw: any, target: Node | null): Block => {
    inText = false
    const block = normalizeBlock(raw, undefined, false)
    insertBlock(block, parent, server && server.parentNode === parent ? server : null)
    const placed = blockNodes(block).filter((node) => node.parentNode === parent)
    if (
      target &&
      target.nodeType === 3 &&
      target.parentNode === parent &&
      !placed.includes(target)
    ) {
      // The block brought its own text node (a slot handed a plain value builds one with
      // `createNodes`, which has no anchor to write into). The server's text is the old
      // render of this position, not another child: clear it so the two do not add up.
      target.textContent = ''
    }
    let next: Node | null
    if (
      target &&
      target.parentNode === parent &&
      target.nodeType === 8 &&
      isRangeStart((target as Comment).data)
    ) {
      next = nextLogical(target)
      lastUnit = target
    } else {
      const last =
        placed.length > 0
          ? placed[placed.length - 1]
          : target && target.parentNode === parent
            ? target
            : null
      next = last ? nextLogical(last) : server
      lastUnit = last
    }
    server = next
    return block
  }

  const nodes: Block[] = []
  const scopes: EffectScope[] = []
  for (let index = 0; index < values.length; index++) {
    const value = values[index]
    if (typeof value === 'function') {
      let hydrating = true
      Vue.renderEffect(() => {
        if (scopes[index]) scopes[index].stop()
        scopes[index] = new EffectScope()
        nodes[index] = scopes[index].run(() => {
          if (hydrating) {
            hydrating = false
            const target = server ?? placeholder ?? anchor
            // A range at this position is the value's own server render: hydrate the value
            // inside it (its roots claim the nested units) so the range stays around them
            // and the first root's own claim does not swallow the range.
            const range = rangeOf(target)
            Vue.setInsertionState(parent, range ? (range[0].nextSibling ?? range[1]) : target)
            const raw = inHydratingBlock(() => value())
            return isBlock(raw) ? placeBlock(raw, target) : placeText(raw)
          }
          return createNode(nodes[index], value(), undefined, false)
        })!
      })
    } else if (isBlock(value)) {
      nodes[index] = placeBlock(value, server)
    } else {
      nodes[index] = placeText(value)
    }
  }

  if (placeholder && !placeholderUsed && placeholder.parentNode === parent) {
    parent.removeChild(placeholder)
  }
  advanceInsertionState(parent)
  // A function value renders under insertion state, and the `createIf` that opens its
  // hydrating block restores the cursor it found on entry. When the caller's cursor was
  // already walking the server nodes (a fragment range being hydrated), that restore
  // leaves it on the first node the run claimed, and the range's owner trims the nodes
  // the run just adopted as stale. Put the cursor back on the next server node the run
  // left for the caller.
  if (server && server.parentNode === parent) {
    syncHydrationCursor(server)
  }
  // The compiler counts this run as one logical child, but its values may have rendered
  // several server units (a fragment range, text, a block). Move the parent's child locator
  // cache to the next server unit under the index the following child will ask for, so a
  // later `setInsertionState(parent, index)` finds it.
  if (runIndex !== undefined) {
    const nextUnit =
      server &&
      server.parentNode === parent &&
      !(server.nodeType === 8 && (server as Comment).data === ']')
        ? server
        : null
    const last = lastUnit as Node | null
    if (nextUnit) {
      locator.$llc = nextUnit
      locator.$lli = runIndex + 1
    } else if (last && last.parentNode === parent) {
      locator.$llc = last
      locator.$lli = runIndex
    }
  }
  return nodes.length === 1 ? nodes[0] : nodes
}

/** Move the hydration cursor onto `node` without adopting it.
 *
 * `createIf`'s once path locates the node through an insertion anchor; with no insertion
 * parent it leaves the cursor where the node is instead of restoring an outer resume
 * point. Its render is a no-op, so the node itself stays untouched. */
function syncHydrationCursor(node: Node) {
  Vue.setInsertionState(undefined as any, node)
  Vue.createIf(alwaysTrue, () => null as any, undefined, 16)
}

/** Leave the insertion state where the next block belongs, so a thunk that builds one
 * `template()` per row hydrates its rows as siblings instead of nesting them.
 *
 * `owner` is the element this call just filled. Inside a range the rows are the range's own
 * children, so the next block is the range child after the one `owner` sits in — not the node
 * after `owner` itself, which is what a row's inner `setNodes` would otherwise advance to.
 * Outside a range there is nothing to advance to: the caller's state is stale either way, and
 * leaving it makes the next `template()` build inside this element. */
function advanceInsertionState(owner: Node) {
  const range = openRanges[openRanges.length - 1]
  if (range) {
    let unit: Node | null = owner
    while (unit && unit.parentNode !== range.parent) unit = unit.parentNode
    const next = unit && unit !== range.close ? nextUnitInRange(unit, range) : null
    if (next) return Vue.setInsertionState(range.parent, next)
  }
  resetInsertionState()
}

/** The ranges whose children are being built right now, innermost last. */
const openRanges: { parent: ParentNode; open: Node; close: Node }[] = []

/** The next server unit inside the open range after `unit`.
 *
 * A range nested inside the open range counts as one unit of its own: a node inside it
 * belongs to that range, so the next unit starts after the nested range closes. A range
 * *starting* at the next position is itself that next unit, returned as its open marker so
 * a block can claim it. */
function nextUnitInRange(unit: Node, range: { open: Node; close: Node }): Node | null {
  const stack: Node[] = []
  for (
    let node = range.open.nextSibling;
    node && node !== range.close && node !== unit;
    node = node.nextSibling
  ) {
    if (node.nodeType !== 8) continue
    const data = (node as Comment).data
    if (isRangeStart(data)) stack.push(node)
    else if (data === ']' && stack.length) stack.pop()
  }
  let next: Node | null = unit.nextSibling
  if (stack.length) {
    const close = rangeOf(stack[stack.length - 1])?.[1]
    if (close) next = close.nextSibling
  }
  while (next && next !== range.close && next.nodeType === 8 && (next as Comment).data === ']') {
    next = next.nextSibling
  }
  return next && next !== range.close ? next : null
}

/** The next logical sibling of `node`: after its own range, skipping any anchor the
 * runtime keeps out of the logical stream. A range starting at the sibling is itself the
 * next logical unit, so it is returned as is — the value that follows may be a block that
 * hydrates that range. */
function nextLogical(node: Node): Node | null {
  const end = rangeOf(node)?.[1] ?? node
  let next: Node | null = end.nextSibling
  while (next && ((next as unknown as { $vha?: number }).$vha ?? 0) & 2) {
    next = next.nextSibling
  }
  return next
}

/** Whether the server wrapped any child of `parent` in a range (a vdom fragment that the
 * vapor compiler inlined into the parent's template). */
function hasRangeChild(parent: ParentNode): boolean {
  for (let node = parent.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === 8 && isRangeStart((node as Comment).data)) return true
  }
  return false
}

/** The close of the server range `node` opens, or null when it opens none. */
function rangeOf(node: Node): [Node, Node] | null {
  if (!node || node.nodeType !== 8) return null
  if (!isRangeStart((node as Comment).data)) return null
  let depth = 0
  for (let cur: Node | null = node; cur; cur = cur.nextSibling) {
    if (cur.nodeType !== 8) continue
    const data = (cur as Comment).data
    if (isRangeStart(data)) depth++
    else if (data === ']' && --depth === 0) return [node, cur]
  }
  return null
}

/** Every range the server writes opens with `[` and closes with `]`: `[` a fragment, `[!` a
 * slot fallback, `[1`… a v-if branch, `[$` a component's roots. */
function isRangeStart(data: string) {
  return data === '[' || data === '[!' || data === '[$' || /^\[\d+$/.test(data)
}

/** The DOM nodes a resolved block renders, in order. A component contributes the nodes its
 * rendered block holds; a fragment optionally contributes its anchor too, which is what
 * tells the server's leftovers apart from the nodes the block took. */
function blockNodes(block: Block | null | undefined, withAnchor = false): Node[] {
  if (block == null) return []
  if (block instanceof Node) return [block]
  if (Array.isArray(block)) {
    return block.flatMap((value) => blockNodes(value, withAnchor))
  }
  if (Vue.isVaporComponent(block)) {
    return blockNodes((block as unknown as { block?: Block }).block ?? null, withAnchor)
  }
  if (Vue.isFragment(block)) {
    const fragment = block as unknown as { nodes: Block; anchor?: Node }
    const nodes = blockNodes(fragment.nodes, withAnchor)
    if (withAnchor && fragment.anchor) nodes.push(fragment.anchor)
    return nodes
  }
  return []
}

/** Place a resolved block in `parent` before `before` when it is still a child of `parent`,
 * otherwise at the end. Nodes already in the DOM (the ones `template()` adopted) stay put. */
function insertBlock(block: Block | null | undefined, parent: Node, before: Node | null) {
  if (block == null || block === before) return
  const place = (node: Node) => {
    if (node.parentNode) return
    if (before && before.parentNode === parent) (before as ChildNode).before(node)
    else (parent as ParentNode).append(node)
  }
  if (block instanceof Node) place(block)
  else if (Array.isArray(block)) {
    for (const value of block) insertBlock(value, parent, before)
  } else if (Vue.isVaporComponent(block)) {
    insertBlock((block as unknown as { block?: Block }).block ?? null, parent, before)
  } else if (Vue.isFragment(block)) {
    const fragment = block as unknown as { nodes: Block; anchor?: Node }
    insertBlock(fragment.nodes, parent, before)
    if (fragment.anchor) place(fragment.anchor)
  }
}

/** Whether the component being rendered is taking over server-rendered html.
 *
 * `useInstanceInfo()` answers it from the instance itself: public, typed, no DOM, and it
 * follows the same flag runtime-vapor branches on. Outside a component render it returns
 * `null`, and there is nothing to hydrate either — hydration is a property of a render. */
function isHydrating() {
  const instanceInfo = Vue.useInstanceInfo()
  return instanceInfo ? instanceInfo.isHydrating : false
}

/** Drop the insertion state, so the next `template()` follows the hydration cursor instead
 * of landing where the last block did.
 *
 * Vue keeps the state module-private and exports no reset, but `setInsertionState` with
 * nothing to point at leaves exactly what `resetInsertionState` does: all three fields
 * undefined. */
function resetInsertionState() {
  Vue.setInsertionState(undefined as any)
}

/**
 * Take the nodes the server rendered as this value's block.
 *
 * `template()` builds a detached tree, so there is nothing in the client's own node to
 * merge with what is on the page: the server's nodes win and become what later updates
 * patch. The first run of the effect only evaluates the value, which is what subscribes
 * it; rendering it there would put a second copy beside the server's.
 */
function adoptNodes(node: Node, value: any) {
  const parent = node.parentNode
  if (!parent) return
  // A single value owns the rest of its parent: the compiler only takes this path when
  // the element's children are all text-like, so the run is everything there is.
  const nodes: Node[] = []
  for (let next: Node | null = node; next; next = next.nextSibling) nodes.push(next)
  const marker = nodes[nodes.length - 1].nextSibling
  let current: Block = nodes.length === 1 ? nodes[0] : nodes
  let hydrating = true
  Vue.renderEffect(() => {
    // A value that renders an element calls `template()`, and while hydrating `template()`
    // has to know which parent it is claiming a child of. Nothing has told it: `child()`
    // leaves no insertion state behind, so it falls back to the component root, matches the
    // template against the wrong node and lets recovery insert a second copy beside the
    // server's. Naming the parent here is the same state the compiler sets before a
    // `createIf` in this position.
    if (hydrating) Vue.setInsertionState(parent, node)
    const next =
      typeof value === 'function' ? (hydrating ? inHydratingBlock(() => value()) : value()) : value
    if (hydrating) {
      hydrating = false
      return
    }
    const block = normalizeBlock(next)
    Vue.remove(current, parent)
    if (block instanceof Node) {
      if (marker) (marker as ChildNode).before(block)
      else (parent as ParentNode).append(block)
    } else {
      Vue.insert(block, parent, marker)
    }
    current = block
  })
}

// defineVaporComponent

type SlotsType = Record<string, VaporSlot>

// overload 1: direct setup function
// (uses user defined props interface)
export function defineVaporComponent<
  Props extends Record<string, any>,
  Emits extends EmitsOptions = {},
  RuntimeEmitsKeys extends string = string,
  Slots extends SlotsType = SlotsType,
  Exposed extends Record<string, any> = Record<string, any>,
  TypeBlock extends Block = Block,
  Emit = EmitFn<Emits>,
>(
  setup: (
    this: void,
    props: Props,
    ctx: {
      emit: Emit
      slots: Slots
      attrs: Record<string, any>
      expose: (exposed?: Exposed) => void
    },
  ) => VaporRenderResult<TypeBlock> | void,
  extraOptions?: VaporComponentOptions<
    (keyof NoInfer<Props>)[],
    Emits,
    RuntimeEmitsKeys,
    Slots,
    Exposed
  > &
    ThisType<void>,
): DefineVaporSetupFnComponent<
  Props & ExposedToProps<Exposed> & SlotsToProps<Slots>,
  [keyof Emits] extends [never] ? EmitFnToEmits<Emit> : Emits,
  Slots,
  Exposed,
  TypeBlock
>
export function defineVaporComponent<
  Props extends Record<string, any>,
  Emits extends EmitsOptions = {},
  RuntimeEmitsKeys extends string = string,
  Slots extends SlotsType = SlotsType,
  Exposed extends Record<string, any> = Record<string, any>,
  TypeBlock extends Block = Block,
  Emit = EmitFn<Emits>,
>(
  this: void,
  setup: (
    props: Props,
    ctx: {
      emit: Emit
      slots: Slots
      attrs: Record<string, any>
      expose: (exposed?: Exposed) => void
    },
  ) => VaporRenderResult<TypeBlock> | void,
  extraOptions?: VaporComponentOptions<
    ComponentObjectPropsOptions<Props>,
    Emits,
    RuntimeEmitsKeys,
    Slots,
    Exposed
  > &
    ThisType<void>,
): DefineVaporSetupFnComponent<
  Props & SlotsToProps<Slots> & ExposedToProps<Exposed>,
  [keyof Emits] extends [never] ? EmitFnToEmits<Emit> : Emits,
  Slots,
  Exposed,
  TypeBlock
>

// overload 2: defineVaporComponent with options object, infer props from options
export function defineVaporComponent<
  // props
  TypeProps,
  RuntimePropsOptions extends ComponentObjectPropsOptions = ComponentObjectPropsOptions,
  RuntimePropsKeys extends string = string,
  // emits
  TypeEmits extends ComponentTypeEmits = {},
  RuntimeEmitsOptions extends EmitsOptions = {},
  RuntimeEmitsKeys extends string = string,
  Slots extends SlotsType = SlotsType,
  Exposed extends Record<string, any> = Record<string, any>,
  // resolved types
  ResolvedEmits extends EmitsOptions = {} extends RuntimeEmitsOptions
    ? EmitFnToEmits<EmitFn<TypeEmits>>
    : RuntimeEmitsOptions,
  InferredProps = unknown extends TypeProps
    ? string extends RuntimePropsKeys
      ? ComponentObjectPropsOptions extends RuntimePropsOptions
        ? {}
        : ExtractPropTypes<RuntimePropsOptions>
      : { [key in RuntimePropsKeys]?: any }
    : TypeProps,
  TypeRefs extends Record<string, unknown> = {},
  TypeBlock extends Block = Block,
>(
  options: VaporComponentOptions<
    RuntimePropsOptions | RuntimePropsKeys[],
    ResolvedEmits,
    RuntimeEmitsKeys,
    Slots,
    Exposed,
    TypeBlock,
    InferredProps
  > & {
    // allow any custom options
    [key: string]: any
  } & ThisType<void>,
): DefineVaporComponent<
  RuntimePropsOptions,
  RuntimePropsKeys,
  InferredProps,
  ResolvedEmits,
  RuntimeEmitsKeys,
  Slots,
  Exposed extends VaporRenderResult ? Record<string, any> : Exposed,
  TypeBlock,
  TypeRefs,
  // MakeDefaultsOptional - if TypeProps is provided, set to false to use
  // user props types verbatim
  unknown extends TypeProps ? true : false
>

/*@__NO_SIDE_EFFECTS__*/
export function defineVaporComponent(options: any, extraOptions?: any) {
  const comp =
    typeof options === 'function'
      ? Object.assign({ name: options.name }, extraOptions, { setup: options })
      : options
  if (comp) {
    if (!('inheritAttrs' in comp)) comp.inheritAttrs = false
    if (comp.setup && !comp.props) {
      const setup = comp.setup
      comp.setup = (_props: any, ctx: any) => setup(ctx ? ctx.attrs : useAttrs(), ctx)
    }
    comp.__vapor = true
  }
  return comp
}

// components

type VaporForSlots<T, Item, GetKey> = {
  default: (
    ...args: string extends keyof Item
      ? [
          item: GetKey extends undefined ? T[keyof T] : ShallowRef<T[keyof T]>,
          key: ShallowRef<keyof T>,
          index: ShallowRef<number>,
        ]
      : [item: GetKey extends undefined ? Item : ShallowRef<Item>, index: ShallowRef<number>]
  ) => any
}

export const VaporFor = <
  T extends any[] | Record<any, any> | number | string | Set<any> | Map<any, any>,
  Item = T extends number
    ? number
    : T extends string
      ? string
      : T extends any[]
        ? T[number]
        : T extends Iterable<infer T1>
          ? T1
          : Record<any, any>,
  GetKeyDefault = (
    ...args: string extends keyof Item
      ? [item: T[keyof T], key: keyof T, index: number]
      : [item: Item, index: number]
  ) => any,
  GetKey extends GetKeyDefault | null | undefined = undefined,
>(
  props: {
    in: T
    getKey?: GetKey extends undefined ? GetKeyDefault : GetKey
  } & SlotsToProps<VaporForSlots<T, Item, GetKey>>,
  {
    slots,
  }: {
    slots: VaporForSlots<T, Item, GetKey>
  },
): Block => {
  // The server has no vapor runtime, so `createFor` is missing there — except
  // when `vue` is aliased to the browser build, where it exists but only warns.
  // `currentInstance` (set by vapor's `setupComponent`, never on the server) is
  // the real divider; `getCurrentInstance()` drops vapor instances.
  if (!Vue.createFor || !(Vue as any).currentInstance) {
    return serverFor(props, slots) as Block
  }
  return Vue.createFor(
    () => props.in as any,
    (item, key, index) => {
      return slots.default
        ? slots.default(
            // @ts-ignore
            props.getKey === undefined ? item.value : item,
            key,
            index,
          )
        : []
    },
    props.getKey === undefined ? (item) => item : (props.getKey as any),
  )
}
VaporFor.__vapor = true

// Server half: vnodes instead of a block, with the arguments `createFor` would
// have passed. `renderList` is v-for's walker — the copy on `vue`, since the
// browser build inlines its own internals.
function serverFor(props: any, slots: any): Block | null {
  if (!slots.default) return null
  const keyed = props.getKey !== undefined
  return renderList(props.in as any, (value: any, key: any, index: any) => {
    // `shallowRef(value)` returns the value itself when it is already a ref.
    const valueRef = shallowRef()
    valueRef.value = value
    const row = slots.default(keyed ? valueRef : value, shallowRef(key), shallowRef(index)) as any[]
    // A slot returns an array even for a single root; passed on as is, every row
    // would get a fragment of its own.
    return row.length > 1 ? Vue.createVNode(Fragment, null, row) : (row[0] ?? null)
  }) as Block
}
