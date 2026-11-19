import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig(({ mode, command }) =>
  mode === "demo"
    ? // Public demo: a static build whose API runs in the page (src/demo), deployed by `npm run demo:deploy` (wrangler.demo.jsonc).
      {
        plugins: [
          react(),
          // "pre", so the build bundles the demo entry instead of only rewriting the finished page.
          { name: "demo-entry", transformIndexHtml: { order: "pre", handler: (html: string) => html.replace("/src/client/main.tsx", "/src/demo/main.ts") } },
        ],
        build: { outDir: "dist-demo", target: "es2022" },
      }
    : {
        // Cross-origin isolation lets the voice model use several CPU threads (public/_headers sets the same when deployed).
        server: { headers: { "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "credentialless" } },
        plugins: [
          react(),
          cloudflare({
            // STANDUP_STATE gives the browser tests their own local database (see scripts/reset-local.mjs).
            persistState: process.env.STANDUP_STATE ? { path: process.env.STANDUP_STATE } : true,
            // Workers AI always runs on Cloudflare, so `npm run dev` opens a short-lived preview under the Worker's name.
            // The deployed site sits behind Cloudflare Access, which blocks that preview, so dev uses its own name.
            // Builds keep the real name ("pm"), so deploys are unaffected. Browser tests (STANDUP_NO_AI) skip Workers AI.
            ...(command === "serve"
              ? {
                  config: (c) => {
                    if (process.env.STANDUP_NO_AI) delete c.ai;
                    return { name: "pm-dev" };
                  },
                }
              : {}),
          }),
        ],
      },
);
