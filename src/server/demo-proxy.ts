/**
 * Lógica pura del proxy de /api/demo: validación, petición saliente y traducción
 * de respuestas. No lee el entorno ni usa globals salvo `fetch`, que se inyecta
 * para poder probarlo.
 */

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export type DemoProxyEnv = {
  LANDING_API_URL?: string | undefined;
  CF_ACCESS_CLIENT_ID?: string | undefined;
  CF_ACCESS_CLIENT_SECRET?: string | undefined;
};

export type DemoPayload = {
  nombre: string;
  apellidos: string;
  organizacion: string;
  cargo: string;
  email: string;
  telefono: string;
  pais: string;
  tipo: string;
  territorio: string;
  mensaje: string;
  locale: string;
};

export type ClientInfo = {
  ip?: string | null | undefined;
  country?: string | null | undefined;
};

export type DemoConfig = {
  apiUrl: string;
  accessClientId: string;
  accessClientSecret: string;
};

export const UPSTREAM_TIMEOUT_MS = 10_000;

type EnvSource = Record<string, unknown> | undefined;

/** Primer valor de texto no vacío de `key` entre las fuentes, en orden. */
function firstString(sources: EnvSource[], key: string): string | undefined {
  for (const source of sources) {
    const value = source?.[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return undefined;
}

/**
 * Lee exactamente las tres variables del proxy, en este orden:
 *
 * 1. `globalThis.__env__`: el `env` de Cloudflare (vars y secrets del Worker). El handler de
 *    Nitro para Cloudflare lo asigna en cada petición, antes de llegar a la ruta. En el runtime
 *    real `process.env` llegó vacío aunque los secretos existían (preview del 03/12).
 * 2. `process.env`: desarrollo local (`vite dev`, Node) y pruebas.
 *
 * Se llama en cada petición, nunca al importar el módulo.
 */
export function envFromRuntime(
  sources: EnvSource[] = [
    (globalThis as { __env__?: Record<string, unknown> }).__env__,
    process.env,
  ],
): DemoProxyEnv {
  return {
    LANDING_API_URL: firstString(sources, "LANDING_API_URL"),
    CF_ACCESS_CLIENT_ID: firstString(sources, "CF_ACCESS_CLIENT_ID"),
    CF_ACCESS_CLIENT_SECRET: firstString(sources, "CF_ACCESS_CLIENT_SECRET"),
  };
}

// Reglas copiadas de la API (landing_api/dominio/reglas.py) para rechazar aquí, sin llamarla,
// lo que ella rechazaría. Si cambian allí, cambian aquí.
const MAX_EMAIL = 254;
const MAX_LOCAL = 64;
const ATEXTO = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+";
const ETIQUETA = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";
// Sin flag `m`: `$` solo casa al final del texto, nunca antes de un `\n` final.
const EMAIL_RE = new RegExp(
  `^${ATEXTO}(?:\\.${ATEXTO})*@${ETIQUETA}(?:\\.${ETIQUETA})*\\.[A-Za-z]{2,63}$`,
);
// Control C0 (incluye \t \n \r), DEL, NEL, separadores Unicode de línea/párrafo y
// marcas bidireccionales (U+202A-U+202E, U+2066-U+2069).
// eslint-disable-next-line no-control-regex
const CONTROL_UNA_LINEA = /[\x00-\x1f\x7f\x85\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
// En el mensaje se admiten \t, \n y \r; el resto de control no.
// eslint-disable-next-line no-control-regex
const CONTROL_MENSAJE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\x85\u2028\u2029]/;

export function isValidEmail(value: string): boolean {
  if (value.length > MAX_EMAIL) return false;
  const local = value.split("@", 1)[0] ?? "";
  if (local.length > MAX_LOCAL) return false;
  return EMAIL_RE.test(value);
}

export function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extraHeaders,
    },
  });
}

export type NormalizeResult =
  { kind: "honeypot" } | { kind: "invalid"; error: string } | { kind: "ok"; payload: DemoPayload };

const LIMITES = {
  nombre: 120,
  apellidos: 120,
  organizacion: 180,
  cargo: 180,
  email: MAX_EMAIL,
  telefono: 80,
  pais: 120,
  tipo: 180,
  territorio: 300,
  mensaje: 5000,
  locale: 20,
} as const satisfies Record<keyof DemoPayload, number>;

const OBLIGATORIOS = ["nombre", "apellidos", "organizacion", "email", "tipo"] as const;

/**
 * Normaliza un campo como la API: `null`/ausente es vacío, otro tipo que no sea texto es
 * inválido, y los caracteres de control se rechazan sobre el valor SIN recortar.
 */
function normalizeField(name: keyof DemoPayload, value: unknown): string | null {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") return null;

  let out = value;
  if (name === "mensaje") {
    if (CONTROL_MENSAJE.test(out)) return null;
    out = out.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  } else if (CONTROL_UNA_LINEA.test(out)) {
    return null;
  }
  out = out.trim();
  // El email no se trunca (cortarlo daría otra dirección); el resto se recorta como antes.
  if (name === "email") return out.length > MAX_EMAIL ? null : out;
  return out.slice(0, LIMITES[name]);
}

/** Valida y normaliza el cuerpo. El payload devuelto no incluye `website`. */
export function normalizeDemoBody(raw: unknown): NormalizeResult {
  const body = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;

  // Honeypot anti-spam. Los usuarios reales nunca rellenan este campo. Como en la API,
  // solo cuenta un texto no vacío; `true`, `1` o `["x"]` se tratan como vacío.
  const trap = body["website"];
  if (typeof trap === "string" && trap.trim()) return { kind: "honeypot" };

  const payload = {} as DemoPayload;
  for (const name of Object.keys(LIMITES) as Array<keyof DemoPayload>) {
    const value = normalizeField(name, body[name]);
    if (value === null) {
      return { kind: "invalid", error: name === "email" ? "Invalid email" : "Invalid field" };
    }
    payload[name] = value;
  }

  if (OBLIGATORIOS.some((name) => !payload[name])) {
    return { kind: "invalid", error: "Missing required fields" };
  }
  if (!isValidEmail(payload.email)) return { kind: "invalid", error: "Invalid email" };

  return { kind: "ok", payload };
}

/** Devuelve la configuración o los nombres (nunca los valores) de lo que falta. */
export function readConfig(
  env: DemoProxyEnv,
): { ok: true; config: DemoConfig } | { ok: false; missing: string[] } {
  const apiUrl = (env.LANDING_API_URL ?? "").trim();
  const accessClientId = (env.CF_ACCESS_CLIENT_ID ?? "").trim();
  const accessClientSecret = (env.CF_ACCESS_CLIENT_SECRET ?? "").trim();

  const missing: string[] = [];
  // El secreto de Access viaja en las cabeceras: solo se permite HTTPS.
  if (!apiUrl || !/^https:\/\/\S/i.test(apiUrl)) missing.push("LANDING_API_URL");
  if (!accessClientId) missing.push("CF_ACCESS_CLIENT_ID");
  if (!accessClientSecret) missing.push("CF_ACCESS_CLIENT_SECRET");
  if (missing.length) return { ok: false, missing };

  return { ok: true, config: { apiUrl, accessClientId, accessClientSecret } };
}

/** `${base}/solicitudes-demo` sin barras duplicadas. */
export function buildUpstreamUrl(apiUrl: string): string {
  return `${apiUrl.replace(/\/+$/, "")}/solicitudes-demo`;
}

export function buildUpstreamRequest(
  config: DemoConfig,
  payload: DemoPayload,
  client: ClientInfo,
  signal: AbortSignal,
): { url: string; init: RequestInit } {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "CF-Access-Client-Id": config.accessClientId,
    "CF-Access-Client-Secret": config.accessClientSecret,
  };
  if (client.ip) headers["X-Cliente-IP"] = client.ip;
  if (client.country) headers["X-Cliente-Pais"] = client.country;

  return {
    url: buildUpstreamUrl(config.apiUrl),
    init: {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
      // Access redirige al login si el token falla: es un error, no se sigue.
      redirect: "manual",
      signal,
    },
  };
}

/** Traduce la respuesta del upstream sin copiar su cuerpo ni sus detalles. */
export function translateUpstreamResponse(upstream: Response): Response {
  const status = upstream.status;
  if (status >= 200 && status < 300) return json({ ok: true });
  // 400/413/422: la API rechazó el cuerpo (validación o tamaño). Sin detalle al navegador.
  if (status === 400 || status === 413 || status === 422)
    return json({ ok: false, error: "Invalid request" }, 400);
  if (status === 429) {
    const retryAfter = upstream.headers.get("Retry-After");
    return json(
      { ok: false, error: "Too many requests" },
      429,
      retryAfter ? { "Retry-After": retryAfter } : {},
    );
  }
  return json({ ok: false, error: "Upstream error" }, 502);
}

export type HandleOptions = {
  env: DemoProxyEnv;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
};

/** Orquesta el flujo completo de POST /api/demo. */
export async function handleDemoRequest(
  request: Request,
  {
    env,
    fetchImpl = (url, init) => fetch(url, init),
    timeoutMs = UPSTREAM_TIMEOUT_MS,
  }: HandleOptions,
): Promise<Response> {
  let raw: unknown;
  try {
    raw = await request.json();
  } catch {
    return json({ ok: false, error: "Invalid JSON body" }, 400);
  }

  const normalized = normalizeDemoBody(raw);
  if (normalized.kind === "honeypot") return json({ ok: true });
  if (normalized.kind === "invalid") return json({ ok: false, error: normalized.error }, 400);

  const configResult = readConfig(env);
  if (!configResult.ok) {
    console.error(`Demo proxy not configured; missing: ${configResult.missing.join(", ")}`);
    return json({ ok: false, error: "Service not configured" }, 503);
  }

  const { url, init } = buildUpstreamRequest(
    configResult.config,
    normalized.payload,
    {
      ip: request.headers.get("cf-connecting-ip"),
      country: request.headers.get("cf-ipcountry"),
    },
    AbortSignal.timeout(timeoutMs),
  );

  // TEMPORAL (diagnóstico de la preview, 03/12): quitar antes de fusionar.
  const diag = request.headers.get("x-diagnostico") === "1";
  try {
    const upstream = await fetchImpl(url, init);
    if (!(upstream.status >= 200 && upstream.status < 300)) {
      console.error(`Demo upstream responded with status ${upstream.status}`);
    }
    const res = translateUpstreamResponse(upstream);
    if (diag) {
      res.headers.set("X-Upstream-Status", String(upstream.status));
      res.headers.set("X-Upstream-Server", upstream.headers.get("server") ?? "");
      res.headers.set("X-Upstream-Cf-Ray", upstream.headers.get("cf-ray") ?? "");
      res.headers.set("X-Upstream-Location", (upstream.headers.get("location") ?? "").slice(0, 80));
    }
    return res;
  } catch (error) {
    const kind = error instanceof Error ? error.name : "UnknownError";
    console.error(`Demo upstream request failed: ${kind}`);
    const res = json({ ok: false, error: "Upstream error" }, 502);
    if (diag) res.headers.set("X-Upstream-Status", `error:${kind}`);
    return res;
  }
}
