import { createFileRoute } from "@tanstack/react-router";
import { envFromRuntime, handleDemoRequest } from "@/server/demo-proxy";

// Proxy hacia la API de TARANIS en el VPS (ver README, «Formulario de demostración»).
// La lógica vive en src/server/demo-proxy.ts; aquí solo se orquesta.
export const Route = createFileRoute("/api/demo")({
  server: {
    handlers: {
      POST: ({ request }) => handleDemoRequest(request, { env: envFromRuntime() }),
    },
  },
});
