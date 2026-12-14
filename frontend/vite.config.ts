import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Split large libraries into their own chunks so that the browser can keep
// them cached when only the application code changes.
const vendorChunks: Record<string, string[]> = {
  react: ['react', 'react-dom', 'scheduler'],
  mui: ['@mui', '@emotion', '@popperjs', 'react-transition-group', 'stylis'],
  hls: ['hls.js'],
}

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  // Proxy configuration removed in favor of CORS
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          const match = id.match(/[\\/]node_modules[\\/]((?:@[^\\/]+[\\/])?[^\\/]+)/)
          if (!match) return undefined
          const pkg = match[1].replace(/\\/g, '/')
          for (const [chunk, packages] of Object.entries(vendorChunks)) {
            if (packages.some(p => pkg === p || pkg.startsWith(`${p}/`))) return chunk
          }
          return 'vendor'
        },
      },
    },
  },
})
