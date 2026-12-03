// @lovable.dev/vite-tanstack-config already includes the following — do NOT add them manually
// or the app will break with duplicate plugins:
//   - TanStack devtools (dev-only, first), tanstackStart, viteReact, tailwindcss, tsConfigPaths,
//     nitro (build-only using cloudflare as a default target), VITE_* env injection, @ path alias,
//     React/TanStack dedupe, error logger plugins, and sandbox detection (port/host/strictPort).
// You can pass additional config via defineConfig({ vite: { ... }, etc... }) if needed.
import { defineConfig } from "@lovable.dev/vite-tanstack-config";
import type { NitroConfig } from "nitro/types";

// Nitro supports Wrangler options beyond the wrapper's narrower Cloudflare type.
// `global_fetch_strictly_public`: sin él, el fetch del Worker a un hostname de su misma zona
// (/api/demo → landing-api.taranisapp.es) va directo al "origen" y no pasa por Access ni por el
// túnel: Cloudflare devuelve 522. Con él se trata como una petición pública normal.
const cloudflare: NitroConfig["cloudflare"] = {
  wrangler: {
    previews: {},
    compatibility_flags: ["nodejs_compat", "global_fetch_strictly_public"],
  },
};

export default defineConfig({
  nitro: { cloudflare },
  tanstackStart: {
    // Redirect TanStack Start's bundled server entry to src/server.ts (our SSR error wrapper).
    // nitro/vite builds from this
    server: { entry: "server" },
  },
});
