import { resolve } from 'node:path'
import { defineConfig } from 'vite'

export default defineConfig({
  build: {
    rollupOptions: {
      input: {
        main: resolve(__dirname, 'index.html'),
        shopeeTest: resolve(__dirname, 'shopee-test.html'),
        shopeeProducts: resolve(__dirname, 'shopee-products.html'),
        parseIssues: resolve(__dirname, 'parse-issues.html'),
        emojiCatalog: resolve(__dirname, 'emoji-catalog.html'),
        artes: resolve(__dirname, 'artes.html'),
        ia: resolve(__dirname, 'ia.html'),
        atendimento: resolve(__dirname, 'atendimento.html'),
      },
    },
  },
  server: {
    port: 5174,
    proxy: {
      '/api': {
        target: 'http://localhost:3030',
        changeOrigin: true,
      },
    },
  },
})
