import { defineConfig } from 'vite-plus'
import VueJsx from 'vue-jsx/vite'

// One component, two builds — which is exactly the pair the hydration bug lives between.
// `DEMO_SSR=1` compiles the JSX to vnodes for `renderToString`, otherwise to vapor ops
// for the client, so the page is really server-rendered and really hydrated.
const ssr = process.env.DEMO_SSR === '1'

export default defineConfig({
  // vite-plus runs oxc before plugins and oxc doesn't read `jsxImportSource` from
  // tsconfig, so point it at our runtime explicitly (same as the playground).
  oxc: { jsx: { importSource: 'vue-jsx' } },
  optimizeDeps: { rolldownOptions: { transform: { jsx: { importSource: 'vue-jsx' } } } },
  plugins: [VueJsx(ssr ? { ssr: true } : { vapor: true })],
  // the demo has no `node_modules` of its own, so the server bundle carries vue with it
  ssr: { noExternal: true },
  build: {
    outDir: ssr ? 'dist/server' : 'dist/client',
    emptyOutDir: true,
    ...(ssr
      ? {
          ssr: 'src/entry-server.ts',
          rollupOptions: { output: { entryFileNames: 'entry-server.js' } },
        }
      : {}),
  },
})
