import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  base: "./",
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    chunkSizeWarningLimit: 1200,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("node_modules/opensheetmusicdisplay")) {
            return "vendor-osmd";
          }
          if (id.includes("node_modules/tone") || id.includes("node_modules/@tonejs")) {
            return "vendor-tone";
          }
          if (id.includes("node_modules/wavesurfer.js")) {
            return "vendor-wavesurfer";
          }
          if (id.includes("node_modules/react") || id.includes("node_modules/lucide-react")) {
            return "vendor-react";
          }
          return undefined;
        },
      },
    },
  },
});
