import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import path from "path";
import { defineConfig } from "vite";

const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
export default defineConfig(async ({ mode }) => ({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
      // This package ships the CSS but does not export it through package.json.
      "@betteroffice/docx-react/styles.css": path.resolve(
        __dirname,
        "./node_modules/@betteroffice/docx-react/dist/styles.css",
      ),
    },
  },
  esbuild: {
    drop: mode === "production" ? (["debugger"] as ["debugger"]) : [],
    pure:
      mode === "production"
        ? ["console.debug", "console.info", "console.trace"]
        : [],
  },
  // Keep vitest OFF .kai/ (agent working dirs — training clones, scratch
  // scripts) — cloned public repos ship their own test suites expecting
  // THEIR deps (js-yaml etc), which explode at import time here.
  test: {
    // Timeouts: CI runners and loaded dev machines are slower than the
    // author's box - several suites lazily import whole store modules in
    // beforeAll/test bodies (chatStore hydration, control bridge store
    // reads) and that import cost lands INSIDE the timed region. The
    // vitest defaults (test 5s / hook 10s) flaked as pure load timeouts
    // there while passing standalone. Generous but bounded.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    // Pin the runner's timezone: wall-clock expectations (reminders'
    // dueLocal, nextOccurrence clock-time preservation, any future
    // local-date rendering) must not depend on the machine running the
    // suite. CI runners are UTC — an unpinned run rendered
    // "2026-11-02T09:00:00+01:00" as 08:00 and failed. The suite is
    // authored and verified under Europe/Budapest (+01:00/+02:00).
    // reminders.test.ts has a guard that fails with a clear message if
    // this pin is removed.
    env: {
      TZ: "Europe/Budapest",
    },
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/cypress/**",
      "**/.{idea,git,cache,output,temp}/**",
      "**/{karma,rollup,webpack,vite,vitest,jest,ava,babel,nyc,cypress,typescript}.config.*",
      "**/.kai/**",
    ],
  },
  build: {
    target:
      process.env.TAURI_ENV_PLATFORM === "windows" ? "chrome120" : "es2022",
    chunkSizeWarningLimit: 1500,
    rollupOptions: {
      input: {
        main: path.resolve(__dirname, "index.html"),
        settings: path.resolve(__dirname, "settings.html"),
      },
      output: {
        manualChunks(id: string) {
          if (!id.includes("node_modules")) return;

          // Each AI provider SDK in its own chunk so unused providers
          // don't bloat the initial load (lazy-imported in agent.ts).
          if (id.includes("@ai-sdk/anthropic")) return "ai-anthropic";
          if (id.includes("@ai-sdk/google")) return "ai-google";
          if (id.includes("@ai-sdk/openai-compatible"))
            return "ai-openai-compat";
          if (id.includes("@ai-sdk/openai")) return "ai-openai";
          if (id.includes("@ai-sdk/cerebras")) return "ai-cerebras";
          if (id.includes("@ai-sdk/groq")) return "ai-groq";
          if (id.includes("@ai-sdk/xai")) return "ai-xai";
          if (id.includes("@ai-sdk/")) return "ai-sdk-shared";

          if (id.includes("/xterm/") || id.includes("@xterm/")) return "xterm";
          if (
            id.includes("@codemirror/") ||
            id.includes("@uiw/codemirror") ||
            id.includes("@replit/codemirror")
          )
            return "codemirror";
          if (id.includes("/streamdown/") || id.includes("@streamdown/"))
            return "streamdown";
          if (id.includes("/mermaid/") || id.includes("mermaid"))
            return "mermaid";
          if (id.includes("/motion/") || id.includes("framer-motion"))
            return "motion";
          if (
            id.includes("/react-dom/") ||
            id.includes("/react/") ||
            id.includes("/scheduler/")
          )
            return "react";
          if (id.includes("@radix-ui/") || id.includes("/radix-ui/"))
            return "radix";
        },
      },
    },
  },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
}));
