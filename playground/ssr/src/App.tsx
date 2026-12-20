import { defineVaporComponent, ref } from 'vue'

// The state the server renders and the client hydrates, shared by both entries.
export const name = ref('Ann')
export const on = ref(true)
export const items = ref([{ id: 1 }])

// `<Box>…</Box>` is the shape issue #89 is actually about: children handed to a component.
// The vapor server renderer wraps a component's own roots in `<!--[$-->…<!--]-->`, and vapor
// hydration only treats `[$` as a component range (`pairRange` sets `$cc` for nothing else).
// `ssr: true` compiles to vnodes and Vue's vnode server renderer writes no such range — it
// wraps slot *children* in `<!--[-->…<!--]-->` instead — so the client's block has nothing
// to claim. Every other row here is an element whose children the client builds itself.
const Box = defineVaporComponent((_props: any, ctx: any) => (
  <div class="box">{ctx.slots.default?.()}</div>
))

// One element per shape from vuejs/vue-jsx#89, each with a stable id so the client can
// read back what hydration actually produced.
//
// `component-children` goes last on purpose: it is the row that still mismatches, and an
// error thrown during the render stops every effect created after it — so anything below it
// would stop updating.
export default defineVaporComponent(() => (
  <main>
    <h1>vapor SSR hydration</h1>
    <p>server-rendered, then hydrated — every row below is read back from the DOM</p>

    <section id="text-run">Welcome back, {name.value}</section>
    <section id="text-first">{name.value} is here</section>
    <section id="v-if">
      <span v-if={on.value}>on</span>
      <span v-else>off</span>
    </section>
    <section id="and-element">{on.value && <b>yes</b>}</section>
    <ul id="list">
      {items.value.map((item) => (
        <li>{item.id}</li>
      ))}
    </ul>
    <section id="array">{['a', 'b']}</section>
    <section id="conditional">{on.value ? 'on' : 'off'}</section>
    <section id="component-children">
      <Box>a {name.value} b</Box>
    </section>
  </main>
))
