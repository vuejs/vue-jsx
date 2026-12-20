// One command for the demo, because the order matters and it is easy to get wrong:
//
//   1. server build  — `DEMO_SSR=1` compiles the same JSX to vnodes for `renderToString`
//   2. client build  — without it the JSX compiles to vapor ops, and the bundle hydrates
//   3. prerender     — writes what the server rendered into the client's index.html
//
// Building the client last overwrites index.html and drops the server markup; prerendering
// before the client build does the same in reverse. Either way the page still looks fine
// and hydration silently starts from nothing, which is the failure this script prevents.
//
//   node build.mjs           build once
//   node build.mjs --watch   build, then rebuild whenever a source file is saved
//
// The static server reads from disk, so it never needs a restart — reload the page.
import { execFileSync } from 'node:child_process'
import { watch } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const demo = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(demo, '../..')
const watching = process.argv.includes('--watch')

const step = (label, command, args, env = {}) => {
  process.stdout.write(`▸ ${label}\n`)
  execFileSync(command, args, {
    cwd: root,
    stdio: watching ? ['ignore', 'ignore', 'inherit'] : 'inherit',
    env: { ...process.env, ...env },
  })
}

function build() {
  step('server build (vnode ssr)', 'vp', ['build', 'playground/ssr'], { DEMO_SSR: '1' })
  step('client build (vapor)', 'vp', ['build', 'playground/ssr'])
  step('prerender', process.execPath, [path.join(demo, 'prerender.mjs')])
  process.stdout.write('\ndone — reload http://localhost:5199\n')
}

build()

if (watching) {
  let timer
  const rebuild = () => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      try {
        build()
      } catch (error) {
        // A broken edit should not take the watcher down; the next save tries again.
        process.stderr.write(`\nbuild failed: ${String(error.message).split('\n')[0]}\n`)
      }
    }, 120)
  }
  for (const target of ['src', 'index.html', 'vite.config.ts']) {
    watch(path.join(demo, target), { recursive: true }, rebuild)
  }
  process.stdout.write('watching src/ — save a file, then reload the page\n')
}
