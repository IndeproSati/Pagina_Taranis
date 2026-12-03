import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { envFromRuntime, handleDemoRequest, type DemoProxyEnv, type FetchLike } from "./demo-proxy";

const ENV: DemoProxyEnv = {
  LANDING_API_URL: "https://api.example.test",
  CF_ACCESS_CLIENT_ID: "client-id-123.access",
  CF_ACCESS_CLIENT_SECRET: "super-secret-value",
};

const VALID = {
  nombre: "  Ana ",
  apellidos: "García",
  organizacion: "Confederación X",
  cargo: "Jefa de área",
  email: "ana@example.org",
  telefono: "600000000",
  pais: "España",
  tipo: "Administración",
  territorio: "Duero",
  mensaje: "Hola",
  locale: "es",
  website: "",
};

function post(body: unknown, headers: Record<string, string> = {}) {
  return new Request("https://taranisapp.com/api/demo", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function upstream(status: number, body = "", headers: Record<string, string> = {}) {
  return new Response(status === 204 ? null : body, { status, headers });
}

function makeFetch(response: Response | (() => Promise<Response>)) {
  return vi.fn<FetchLike>(async () => (typeof response === "function" ? response() : response));
}

async function readJson(res: Response) {
  return (await res.json()) as Record<string, unknown>;
}

let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("entrada", () => {
  it("rechaza JSON inválido con 400 y sin llamar al upstream", async () => {
    const fetchImpl = makeFetch(upstream(201));
    const res = await handleDemoRequest(post("{no es json"), { env: ENV, fetchImpl });
    expect(res.status).toBe(400);
    expect(await readJson(res)).toEqual({ ok: false, error: "Invalid JSON body" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("honeypot relleno: 200 ok sin reenviar nada, aunque falte configuración", async () => {
    const fetchImpl = makeFetch(upstream(201));
    const res = await handleDemoRequest(post({ ...VALID, website: "http://spam" }), {
      env: {},
      fetchImpl,
    });
    expect(res.status).toBe(200);
    expect(await readJson(res)).toEqual({ ok: true });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each(["nombre", "apellidos", "organizacion", "email", "tipo"])(
    "400 si falta el obligatorio %s",
    async (campo) => {
      const fetchImpl = makeFetch(upstream(201));
      const res = await handleDemoRequest(post({ ...VALID, [campo]: "   " }), {
        env: ENV,
        fetchImpl,
      });
      expect(res.status).toBe(400);
      expect(await readJson(res)).toEqual({ ok: false, error: "Missing required fields" });
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it("400 si el cuerpo no es un objeto", async () => {
    const fetchImpl = makeFetch(upstream(201));
    const res = await handleDemoRequest(post("null"), { env: ENV, fetchImpl });
    expect(res.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ["sin arroba", "ana.example.org"],
    ["sin dominio", "ana@example"],
    ["con espacio", "ana @example.org"],
    ["salto de línea \\n", "ana@example.org\nBcc: x@y.z"],
    ["retorno \\r", "ana@example.org\rBcc: x@y.z"],
    ["salto interior", "ana\n@example.org"],
  ])("400 con email inválido (%s)", async (_nombre, email) => {
    const fetchImpl = makeFetch(upstream(201));
    const res = await handleDemoRequest(post({ ...VALID, email }), { env: ENV, fetchImpl });
    expect(res.status).toBe(400);
    expect(await readJson(res)).toEqual({ ok: false, error: "Invalid email" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("validación igual que la de la API", () => {
  it.each([
    ["email con ñ/tilde (no ASCII)", { email: "josé@example.org" }],
    ["parte local de 65", { email: `${"a".repeat(65)}@example.org` }],
    ["dominio con doble punto", { email: "a@b..org" }],
    ["dominio que empieza por guion", { email: "a@-b.org" }],
    [
      "email de más de 254",
      { email: `a@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(63)}.${"e".repeat(63)}.org` },
    ],
    ["tabulador dentro de nombre", { nombre: "An\ta" }],
    ["salto de línea final en nombre", { nombre: "Ana\n" }],
    ["NEL en organizacion", { organizacion: "Org\u0085X" }],
    ["U+2028 en cargo", { cargo: "Jefa\u2028de área" }],
    ["U+2029 en tipo", { tipo: "Admin\u2029" }],
    ["bidi U+202E en apellidos", { apellidos: "Gar\u202ecía" }],
    ["bidi U+2066 en territorio", { territorio: "Du\u2066ero" }],
    ["DEL en telefono", { telefono: "600\u007f000" }],
    ["NUL en mensaje", { mensaje: "hola\u0000mundo" }],
    ["campo que no es texto", { nombre: 42 }],
  ])("400 y sin fetch: %s", async (_motivo, cambio) => {
    const fetchImpl = makeFetch(upstream(201));
    const res = await handleDemoRequest(post({ ...VALID, ...cambio }), { env: ENV, fetchImpl });
    expect(res.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    ["parte local de 64", { email: `${"a".repeat(64)}@example.org` }],
    ["email con subdominios y +", { email: "ana+demo@mail.dep.example.org" }],
    ["mensaje con saltos de línea y tabulador", { mensaje: "Hola\r\nlinea\tdos\nfin" }],
    ["opcional null", { cargo: null, mensaje: null }],
  ])("acepta: %s", async (_motivo, cambio) => {
    const fetchImpl = makeFetch(upstream(201));
    const res = await handleDemoRequest(post({ ...VALID, ...cambio }), { env: ENV, fetchImpl });
    expect(res.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("normaliza \\r\\n del mensaje a \\n", async () => {
    const fetchImpl = makeFetch(upstream(201));
    await handleDemoRequest(post({ ...VALID, mensaje: "a\r\nb\rc" }), { env: ENV, fetchImpl });
    const body = JSON.parse(fetchImpl.mock.calls[0]![1].body as string) as Record<string, string>;
    expect(body["mensaje"]).toBe("a\nb\nc");
  });

  it.each([true, 1, ["x"], { a: 1 }, null, "   "])(
    "honeypot con valor que no es texto o está vacío (%j) se trata como vacío",
    async (website) => {
      const fetchImpl = makeFetch(upstream(201));
      const res = await handleDemoRequest(post({ ...VALID, website }), { env: ENV, fetchImpl });
      expect(res.status).toBe(200);
      // No es honeypot: se valida y se reenvía (la API recibe la solicitud).
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    },
  );
});

describe("cabeceras del navegador", () => {
  it("no se confía en X-Cliente-* ni CF-Access-* ni Authorization del navegador", async () => {
    const fetchImpl = makeFetch(upstream(201));
    await handleDemoRequest(
      post(VALID, {
        "X-Cliente-IP": "6.6.6.6",
        "X-Cliente-Pais": "XX",
        "CF-Access-Client-Id": "falso-id",
        "CF-Access-Client-Secret": "falso-secreto",
        Authorization: "Bearer falso",
      }),
      { env: ENV, fetchImpl },
    );
    const headers = fetchImpl.mock.calls[0]![1].headers as Record<string, string>;
    expect(headers).not.toHaveProperty("X-Cliente-IP");
    expect(headers).not.toHaveProperty("X-Cliente-Pais");
    expect(headers).not.toHaveProperty("Authorization");
    expect(headers["CF-Access-Client-Id"]).toBe(ENV.CF_ACCESS_CLIENT_ID);
    expect(headers["CF-Access-Client-Secret"]).toBe(ENV.CF_ACCESS_CLIENT_SECRET);
  });

  it("la IP sale de cf-connecting-ip, no de X-Cliente-IP", async () => {
    const fetchImpl = makeFetch(upstream(201));
    await handleDemoRequest(
      post(VALID, { "X-Cliente-IP": "6.6.6.6", "cf-connecting-ip": "203.0.113.9" }),
      {
        env: ENV,
        fetchImpl,
      },
    );
    const headers = fetchImpl.mock.calls[0]![1].headers as Record<string, string>;
    expect(headers["X-Cliente-IP"]).toBe("203.0.113.9");
  });
});

describe("envFromRuntime", () => {
  const g = globalThis as { __env__?: Record<string, unknown> | undefined };
  const CF = {
    LANDING_API_URL: "https://cf.test",
    CF_ACCESS_CLIENT_ID: "cf-id",
    CF_ACCESS_CLIENT_SECRET: "cf-secret",
  };

  it("lee exactamente las tres variables y ninguna más", () => {
    const entorno = { ...CF, RESEND_API_KEY: "no", OTRA: "no" };
    expect(envFromRuntime([entorno])).toEqual(CF);
  });

  it("prefiere el env de Cloudflare (globalThis.__env__) a process.env", () => {
    const antes = g.__env__;
    g.__env__ = { ...CF };
    vi.stubEnv("LANDING_API_URL", "https://proceso.test");
    try {
      expect(envFromRuntime()).toEqual(CF);
    } finally {
      g.__env__ = antes;
      vi.unstubAllEnvs();
    }
  });

  it("con process.env vacío (como en el Worker) basta el env de Cloudflare", () => {
    expect(envFromRuntime([{ ...CF }, {}])).toEqual(CF);
  });

  it("sin env de Cloudflare cae a process.env (desarrollo local)", () => {
    const antes = g.__env__;
    g.__env__ = undefined;
    vi.stubEnv("LANDING_API_URL", "https://real.test");
    vi.stubEnv("CF_ACCESS_CLIENT_ID", "real-id");
    vi.stubEnv("CF_ACCESS_CLIENT_SECRET", "real-secret");
    try {
      expect(envFromRuntime()).toEqual({
        LANDING_API_URL: "https://real.test",
        CF_ACCESS_CLIENT_ID: "real-id",
        CF_ACCESS_CLIENT_SECRET: "real-secret",
      });
    } finally {
      g.__env__ = antes;
      vi.unstubAllEnvs();
    }
  });

  it("ignora valores vacíos o que no son texto y prueba la siguiente fuente", () => {
    expect(
      envFromRuntime([
        { LANDING_API_URL: "  ", CF_ACCESS_CLIENT_ID: 42, CF_ACCESS_CLIENT_SECRET: { x: 1 } },
        { ...CF },
      ]),
    ).toEqual(CF);
  });

  it("sin variables, todo undefined (y el proxy responde 503)", async () => {
    expect(envFromRuntime([undefined, {}])).toEqual({
      LANDING_API_URL: undefined,
      CF_ACCESS_CLIENT_ID: undefined,
      CF_ACCESS_CLIENT_SECRET: undefined,
    });
    const res = await handleDemoRequest(post(VALID), {
      env: envFromRuntime([undefined, {}]),
      fetchImpl: makeFetch(upstream(201)),
    });
    expect(res.status).toBe(503);
  });
});

describe("configuración", () => {
  it.each([
    "http://api.example.test",
    "api.example.test",
    "ftp://api.example.test",
    "https://",
    "//api.example.test",
  ])("503 si LANDING_API_URL no es https (%s), sin imprimir la URL", async (url) => {
    const fetchImpl = makeFetch(upstream(201));
    const res = await handleDemoRequest(post(VALID), {
      env: { ...ENV, LANDING_API_URL: url },
      fetchImpl,
    });
    expect(res.status).toBe(503);
    expect(await readJson(res)).toEqual({ ok: false, error: "Service not configured" });
    expect(fetchImpl).not.toHaveBeenCalled();
    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).toContain("LANDING_API_URL");
    expect(logged).not.toContain(url);
  });

  it.each(["LANDING_API_URL", "CF_ACCESS_CLIENT_ID", "CF_ACCESS_CLIENT_SECRET"] as const)(
    "503 si falta %s, sin imprimir valores",
    async (clave) => {
      const fetchImpl = makeFetch(upstream(201));
      const res = await handleDemoRequest(post(VALID), {
        env: { ...ENV, [clave]: undefined },
        fetchImpl,
      });
      expect(res.status).toBe(503);
      expect(await readJson(res)).toEqual({ ok: false, error: "Service not configured" });
      expect(fetchImpl).not.toHaveBeenCalled();
      expect(errorSpy).toHaveBeenCalled();
      const logged = JSON.stringify(errorSpy.mock.calls);
      expect(logged).toContain(clave);
      expect(logged).not.toContain(ENV.LANDING_API_URL!);
      expect(logged).not.toContain(ENV.CF_ACCESS_CLIENT_ID!);
      expect(logged).not.toContain(ENV.CF_ACCESS_CLIENT_SECRET!);
    },
  );

  it("503 con el entorno vacío o con valores en blanco", async () => {
    const fetchImpl = makeFetch(upstream(201));
    const vacio = await handleDemoRequest(post(VALID), { env: {}, fetchImpl });
    const blanco = await handleDemoRequest(post(VALID), {
      env: { ...ENV, CF_ACCESS_CLIENT_SECRET: "   " },
      fetchImpl,
    });
    expect(vacio.status).toBe(503);
    expect(blanco.status).toBe(503);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("petición saliente", () => {
  it("envía URL, cabeceras de Access, IP y país, y el cuerpo sin website", async () => {
    const fetchImpl = makeFetch(upstream(201));
    const res = await handleDemoRequest(
      post(VALID, { "cf-connecting-ip": "203.0.113.7", "cf-ipcountry": "ES" }),
      { env: ENV, fetchImpl },
    );
    expect(res.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://api.example.test/solicitudes-demo");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("manual");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.headers).toEqual({
      "Content-Type": "application/json",
      "CF-Access-Client-Id": ENV.CF_ACCESS_CLIENT_ID,
      "CF-Access-Client-Secret": ENV.CF_ACCESS_CLIENT_SECRET,
      "X-Cliente-IP": "203.0.113.7",
      "X-Cliente-Pais": "ES",
    });

    const body = JSON.parse(init.body as string) as Record<string, unknown>;
    expect(body).not.toHaveProperty("website");
    expect(body).toEqual({
      nombre: "Ana",
      apellidos: "García",
      organizacion: "Confederación X",
      cargo: "Jefa de área",
      email: "ana@example.org",
      telefono: "600000000",
      pais: "España",
      tipo: "Administración",
      territorio: "Duero",
      mensaje: "Hola",
      locale: "es",
    });
  });

  it("no manda X-Cliente-IP ni X-Cliente-Pais si Cloudflare no los aporta", async () => {
    const fetchImpl = makeFetch(upstream(201));
    await handleDemoRequest(post(VALID), { env: ENV, fetchImpl });
    const headers = fetchImpl.mock.calls[0]![1].headers as Record<string, string>;
    expect(headers).not.toHaveProperty("X-Cliente-IP");
    expect(headers).not.toHaveProperty("X-Cliente-Pais");
  });

  it("no duplica la barra si LANDING_API_URL termina en /", async () => {
    const fetchImpl = makeFetch(upstream(201));
    await handleDemoRequest(post(VALID), {
      env: { ...ENV, LANDING_API_URL: "https://api.example.test/base//" },
      fetchImpl,
    });
    expect(fetchImpl.mock.calls[0]![0]).toBe("https://api.example.test/base/solicitudes-demo");
  });

  it("recorta los campos a su longitud máxima antes de reenviar", async () => {
    const fetchImpl = makeFetch(upstream(201));
    await handleDemoRequest(
      post({ ...VALID, mensaje: "x".repeat(6000), nombre: "n".repeat(500) }),
      {
        env: ENV,
        fetchImpl,
      },
    );
    const body = JSON.parse(fetchImpl.mock.calls[0]![1].body as string) as Record<string, string>;
    expect(body["mensaje"]).toHaveLength(5000);
    expect(body["nombre"]).toHaveLength(120);
  });
});

describe("traducción de respuestas", () => {
  it.each([200, 201, 202, 204])("%i del upstream -> 200 ok", async (status) => {
    const res = await handleDemoRequest(post(VALID), {
      env: ENV,
      fetchImpl: makeFetch(upstream(status)),
    });
    expect(res.status).toBe(200);
    expect(await readJson(res)).toEqual({ ok: true });
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });

  // Todos los códigos que declara la API (landing_api/interfaces/http/rutas.py) y lo que
  // devuelve el proxy para cada uno.
  it.each([
    [200, "honeypot de la API", 200, { ok: true }],
    [201, "solicitud guardada", 200, { ok: true }],
    [403, "falla el token de Access", 502, { ok: false, error: "Upstream error" }],
    [413, "cuerpo mayor de 64 KB", 400, { ok: false, error: "Invalid request" }],
    [422, "validación de la API", 400, { ok: false, error: "Invalid request" }],
    [429, "límite por IP", 429, { ok: false, error: "Too many requests" }],
    [503, "falta un recurso o configuración", 502, { ok: false, error: "Upstream error" }],
    [400, "petición mal formada", 400, { ok: false, error: "Invalid request" }],
    [500, "error no previsto", 502, { ok: false, error: "Upstream error" }],
  ])("contrato con la API: %i (%s) -> %i", async (status, _motivo, esperado, cuerpo) => {
    const res = await handleDemoRequest(post(VALID), {
      env: ENV,
      fetchImpl: makeFetch(
        upstream(status, '{"detail":[{"campo":"email","mensaje":"interno"}]}', {
          "Retry-After": "30",
        }),
      ),
    });
    expect(res.status).toBe(esperado);
    expect(await readJson(res)).toEqual(cuerpo);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.has("Retry-After")).toBe(status === 429);
  });

  it("429 -> 429 y copia Retry-After", async () => {
    const res = await handleDemoRequest(post(VALID), {
      env: ENV,
      fetchImpl: makeFetch(upstream(429, "slow down", { "Retry-After": "120" })),
    });
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("120");
    expect(await readJson(res)).toEqual({ ok: false, error: "Too many requests" });
  });

  it("429 sin Retry-After no inventa la cabecera", async () => {
    const res = await handleDemoRequest(post(VALID), {
      env: ENV,
      fetchImpl: makeFetch(upstream(429)),
    });
    expect(res.status).toBe(429);
    expect(res.headers.has("Retry-After")).toBe(false);
  });

  it.each([401, 403, 404, 500, 503])("%i -> 502 Upstream error", async (status) => {
    const res = await handleDemoRequest(post(VALID), {
      env: ENV,
      fetchImpl: makeFetch(upstream(status, "stack trace interno")),
    });
    expect(res.status).toBe(502);
    expect(await readJson(res)).toEqual({ ok: false, error: "Upstream error" });
  });

  it("302 (Access redirige al login) -> 502, sin seguir la redirección", async () => {
    const fetchImpl = makeFetch(
      upstream(302, "", { Location: "https://team.cloudflareaccess.com/login" }),
    );
    const res = await handleDemoRequest(post(VALID), { env: ENV, fetchImpl });
    expect(res.status).toBe(502);
    expect(await readJson(res)).toEqual({ ok: false, error: "Upstream error" });
    expect(res.headers.has("Location")).toBe(false);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]![1].redirect).toBe("manual");
  });

  it("error de red -> 502", async () => {
    const fetchImpl = makeFetch(() => Promise.reject(new TypeError("fetch failed: ECONNREFUSED")));
    const res = await handleDemoRequest(post(VALID), { env: ENV, fetchImpl });
    expect(res.status).toBe(502);
    expect(await readJson(res)).toEqual({ ok: false, error: "Upstream error" });
  });

  it("timeout -> 502", async () => {
    // El fetch simulado no responde nunca: solo termina cuando salta la señal.
    const fetchImpl = vi.fn<FetchLike>(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
        }),
    );
    const res = await handleDemoRequest(post(VALID), { env: ENV, fetchImpl, timeoutMs: 20 });
    expect(res.status).toBe(502);
    expect(await readJson(res)).toEqual({ ok: false, error: "Upstream error" });
  });

  it("pasa la señal al fetch y un fetch que la respeta acaba en 502 al vencer el plazo", async () => {
    let senal: AbortSignal | undefined;
    const fetchImpl = vi.fn<FetchLike>((_url, init) => {
      senal = init.signal as AbortSignal;
      return new Promise<Response>((_resolve, reject) => {
        senal!.addEventListener("abort", () => reject(senal!.reason));
      });
    });
    const pendiente = handleDemoRequest(post(VALID), { env: ENV, fetchImpl, timeoutMs: 300 });
    await vi.waitFor(() => expect(senal).toBeDefined());
    expect(senal!.aborted).toBe(false);
    const res = await pendiente;
    expect(senal!.aborted).toBe(true);
    expect(res.status).toBe(502);
    expect(await readJson(res)).toEqual({ ok: false, error: "Upstream error" });
    expect(JSON.stringify(errorSpy.mock.calls)).toContain("TimeoutError");
  });

  it("usa un timeout de 10 s por defecto", async () => {
    const spy = vi.spyOn(AbortSignal, "timeout");
    await handleDemoRequest(post(VALID), { env: ENV, fetchImpl: makeFetch(upstream(201)) });
    expect(spy).toHaveBeenCalledWith(10_000);
  });
});

describe("fugas", () => {
  it("ninguna respuesta ni log incluye cuerpo del usuario, secretos o detalles del upstream", async () => {
    const detalle = "DETALLE-INTERNO-DEL-UPSTREAM";
    const casos: Array<() => Promise<Response>> = [
      () => Promise.resolve(upstream(201, detalle)),
      () => Promise.resolve(upstream(400, detalle)),
      () => Promise.resolve(upstream(429, detalle, { "Retry-After": "5" })),
      () => Promise.resolve(upstream(500, detalle)),
      () => Promise.resolve(upstream(302, detalle, { Location: `https://x.test/${detalle}` })),
      () => Promise.reject(new Error(`${detalle} ${ENV.CF_ACCESS_CLIENT_SECRET}`)),
    ];

    for (const caso of casos) {
      const res = await handleDemoRequest(post(VALID), { env: ENV, fetchImpl: makeFetch(caso) });
      const cuerpo = await res.text();
      const cabeceras = JSON.stringify([...res.headers.entries()]);
      for (const prohibido of [
        detalle,
        ENV.CF_ACCESS_CLIENT_SECRET!,
        ENV.CF_ACCESS_CLIENT_ID!,
        ENV.LANDING_API_URL!,
        VALID.email,
      ]) {
        expect(cuerpo).not.toContain(prohibido);
        expect(cabeceras).not.toContain(prohibido);
      }
    }

    const logs = JSON.stringify(errorSpy.mock.calls);
    for (const prohibido of [
      detalle,
      ENV.CF_ACCESS_CLIENT_SECRET!,
      ENV.CF_ACCESS_CLIENT_ID!,
      VALID.email,
      VALID.nombre.trim(),
      VALID.mensaje,
    ]) {
      expect(logs).not.toContain(prohibido);
    }
  });
});
