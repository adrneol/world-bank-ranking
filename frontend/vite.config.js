import react from '@vitejs/plugin-react'
import { defineConfig, loadEnv } from 'vite'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { publicDocuments } from './public-pages.js'
import { locationEndpoint } from './server/locationPlugin.js'
import { createApiForward } from './server/apiForward.js'

const catalog = JSON.parse(readFileSync(new URL('./data-catalog.json', import.meta.url), 'utf8'))
const productionHost = process.env.VERCEL_PROJECT_PRODUCTION_URL
const origin = productionHost ? `https://${productionHost}` : null
const localBackend = 'http://localhost:3001'
const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

export default defineConfig(({ command, mode, isPreview }) => {
  const plugins = [react(), locationEndpoint(), publicDocuments({ origin, catalog })]
  if (command === 'serve' && mode === 'development' && !isPreview && process.env.NODE_ENV !== 'production') {
    const directory = fileURLToPath(new URL('.', import.meta.url))
    const { API_PROXY_SECRET } = loadEnv(mode, directory, 'API_PROXY_SECRET')
    if (API_PROXY_SECRET) {
      const forward = createApiForward({
        origin: () => localBackend,
        secret: () => API_PROXY_SECRET,
        client: req => req.socket.remoteAddress,
      })
      plugins.push({
        name: 'local-research-forwarder',
        configureServer(server) {
          server.middlewares.use((req, res, next) => {
            if (!req.url?.startsWith('/api/') ||
                !loopback.has(req.socket.localAddress) || !loopback.has(req.socket.remoteAddress) ||
                !/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(req.headers.host ?? '')) return next()
            return forward(req, res)
          })
        },
      })
    }
  }
  return {
    plugins,
    server: {
      port: 5173,
      proxy: {
        // Default for a local backend without trusted ingress configured.
        '/api': { target: localBackend, changeOrigin: true },
      },
    },
  }
})
