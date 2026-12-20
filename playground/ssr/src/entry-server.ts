import { createSSRApp } from 'vue'
import { renderToString } from 'vue/server-renderer'
import App from './App'

// The server compiles the same JSX to vnodes (`ssr: true`) and lets Vue's server renderer
// write them out, which is what a real SSR deployment does.
export const render = () => renderToString(createSSRApp(App))
