import { defineConfig } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "path";

// https://vitejs.dev/config/
export default defineConfig(() => ({
  server: {
    host: "::",
    port: 8080,
    hmr: {
      overlay: false,
    },
    proxy: {
      "/api/": {
        target: "http://127.0.0.1:8787",
        changeOrigin: true,
      },
      "/webhook/": {
        target: "http://127.0.0.1:8787",
        changeOrigin: true,
      },
      "/sitemap.xml": {
        target: "http://127.0.0.1:8787",
        changeOrigin: true,
      },
      "/llms.txt": {
        target: "http://127.0.0.1:8787",
        changeOrigin: true,
      },
      "/llms-full.txt": {
        target: "http://127.0.0.1:8787",
        changeOrigin: true,
      },
    },
  },
  plugins: [
    react(),
    {
      name: "spa-license-fallback",
      configureServer(server) {
        server.middlewares.use((req, _res, next) => {
          if (req.url && (req.url === "/license" || req.url.startsWith("/license?"))) {
            req.url = "/index.html";
          }
          next();
        });
      },
    },
  ],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  esbuild: {
    drop: ["debugger"],
    legalComments: "none",
  },
  build: {
    sourcemap: false,
    minify: "esbuild",
    chunkSizeWarningLimit: 1000,
    rollupOptions: {
      output: {
        manualChunks: {
          "vendor-react": ["react", "react-dom", "react-router-dom"],
          "vendor-xyflow": ["@xyflow/react"],
          "vendor-motion": ["framer-motion", "lucide-react"],
          "vendor-supabase": ["@supabase/supabase-js", "@tanstack/react-query"],
        },
      },
    },
  },
}));
