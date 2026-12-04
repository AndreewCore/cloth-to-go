/**
 * Límites de tasa (etapa 4·5): lo que un cliente puede repetir sin control.
 *
 * Se vigila que el inicio de sesión y la cotización corten por IP, que las
 * escrituras del cliente corten por sesión (y que otra sesión tenga su propio
 * cupo), que el 429 hable en español y que el asistente no deje que una sola
 * IP se gaste el cupo diario de todos.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";

// `pnpm test` sube los topes para que el resto de la suite pueda crear decenas
// de pedidos por minuto. Este archivo corre en su propio proceso y prueba los
// de verdad: se fijan antes de importar la app, que los lee al cargar.
process.env.RATE_LOGIN_PER_MINUTE = "10";
process.env.RATE_WRITE_PER_MINUTE = "20";
const { buildApp } = await import("../src/app.js");
const { default: prisma } = await import("../src/db.js");
const { createChatLimiter } = await import("../src/chat.js");
const { RATE_MAX, rateLimitHook } = await import("../src/http.js");
const { purge } = await import("./helpers/db.js");

const SUBS = ["test-sub-limites-a", "test-sub-limites-b"];
let app;

before(async () => {
  app = buildApp({ verifyGoogleToken: async (t) => ({ sub: t, email: `${t}@test`, name: t }) });
  await app.ready();
});

after(async () => {
  await purge({ subs: SUBS });
  await app.close();
  await prisma.$disconnect();
});

test("el inicio de sesión corta por IP y responde 429 en español", async () => {
  const max = RATE_MAX.login;
  const codigos = [];
  for (let i = 0; i <= max; i++) {
    // Credencial vacía: 401 sin crear sesión, pero cuenta para el límite.
    const res = await app.inject({ method: "POST", url: "/api/auth/google", payload: {}, remoteAddress: "10.0.0.1" });
    codigos.push(res.statusCode);
  }
  assert.deepEqual(codigos.slice(0, max), Array(max).fill(401));
  const ultima = await app.inject({ method: "POST", url: "/api/auth/google", payload: {}, remoteAddress: "10.0.0.1" });
  assert.equal(ultima.statusCode, 429);
  assert.match(ultima.json().error, /Demasiadas peticiones seguidas/);

  const otra = await app.inject({ method: "POST", url: "/api/auth/google", payload: {}, remoteAddress: "10.0.0.2" });
  assert.equal(otra.statusCode, 401, "otra IP tiene su propio cupo");
});

test("las escrituras del cliente cortan por sesión, no por IP", async () => {
  const max = RATE_MAX.write;
  const marcar = (sub) => app.inject({
    method: "POST",
    url: "/api/me/notices/read",
    payload: {},
    headers: { authorization: `Bearer ${sub}` },
  });
  for (let i = 0; i < max; i++) assert.equal((await marcar(SUBS[0])).statusCode, 200);
  assert.equal((await marcar(SUBS[0])).statusCode, 429);
  assert.equal((await marcar(SUBS[1])).statusCode, 200, "otra cuenta desde la misma IP sigue pudiendo");
});

test("el asistente corta también por IP y día, antes de gastar el cupo global", () => {
  let t = Date.parse("2026-12-02T12:00:00Z");
  const allow = createChatLimiter({ perMinute: 100, perDay: 1000, perIpDay: 3, now: () => t });
  assert.equal(allow("a"), true);
  assert.equal(allow("a"), true);
  assert.equal(allow("a"), true);
  t += 120_000;
  assert.equal(allow("a"), false, "aunque pasó el minuto, la IP agotó su día");
  assert.equal(allow("b"), true, "las demás siguen");
  t += 24 * 60 * 60 * 1000;
  assert.equal(allow("a"), true, "al día siguiente vuelve a tener cupo");
});

test("el limitador olvida a quien no volvió y la ventana se desliza", async () => {
  let t = 0;
  const hook = rateLimitHook({ max: 2, windowMs: 1000, now: () => t });
  const req = (ip) => ({ ip, routeOptions: { url: "/x" } });
  await hook(req("a"));
  await hook(req("a"));
  await assert.rejects(hook(req("a")), (err) => err.statusCode === 429);
  t = 1001;
  await hook(req("a"));
});
