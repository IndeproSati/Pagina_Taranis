import { defineConfig } from "vitest/config";

// Config aparte de vite.config.ts: ese carga los plugins de Lovable/TanStack/Nitro,
// que no hacen falta para probar lógica pura.
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});
