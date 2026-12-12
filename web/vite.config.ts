import { defineConfig } from "vite"
import solid from "vite-plugin-solid"

// The server (SPLICE_PORT, default 4740) serves the built UI from web/dist.
// In dev, Vite proxies /api (HTTP and the project WebSocket) to it.
const server = `http://127.0.0.1:${process.env.SPLICE_PORT ?? "4740"}`

export default defineConfig({
  plugins: [solid()],
  server: {
    host: "127.0.0.1",
    port: Number(process.env.WEB_PORT ?? 5174),
    proxy: { "/api": { target: server, ws: true, changeOrigin: false } },
  },
  preview: { host: "127.0.0.1" },
  build: { outDir: "dist", target: "es2022" },
})