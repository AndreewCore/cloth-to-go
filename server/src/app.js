/**
 * Construcción de la instancia Fastify y registro de rutas.
 *
 * Se separa del arranque (server.js) para que los tests puedan levantar la app
 * en memoria con `app.inject()` sin abrir un puerto real.
 */
import Fastify from "fastify";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import { registerAdminPanel } from "./admin.js";
import { createGoogleVerifier } from "./googleAuth.js";
import { createAuthGuards, isStaff, upsertUser } from "./auth.js";
import { createSession, revokeSession } from "./sessions.js";
import { registerOrderRoutes } from "./orders.js";
import { registerPointsRoutes } from "./points.js";
import { registerQuoteRoutes } from "./quote.js";
import { getTaxonomy, listPublicProducts, registerCatalogRoutes } from "./catalog.js";
import { registerItemRoutes } from "./items.js";
import { registerOperationRoutes } from "./operations.js";
import { registerCatalogAdminRoutes } from "./catalogAdmin.js";
import { registerTaxonomyAdminRoutes } from "./taxonomyAdmin.js";
import { registerPricingAdminRoutes } from "./pricingAdmin.js";
import { registerActivityRoutes } from "./activity.js";
import { registerReviewRoutes } from "./reviews.js";
import { registerModerationRoutes } from "./moderation.js";
import { registerNoticeRoutes } from "./notices.js";
import { mailerFromEnv } from "./mail.js";
import { MULTIPART_LIMITS, createUploadLimiter } from "./photos.js";
import { storageFromEnv } from "./storage.js";
import { registerImpactRoutes } from "./impact.js";
import { registerCalendarRoutes } from "./calendar.js";
import { AJV_OPTIONS, bodySchema, RATE, S, validationMessage } from "./http.js";
import {
  registerChatRoutes, createGeminiAsk, createChatLimiter, loadKnowledge, DEFAULT_GEMINI_MODEL,
} from "./chat.js";

/**
 * Resuelve la política de CORS a partir de CORS_ORIGINS.
 *
 * Con la variable definida (lista separada por comas) solo esos orígenes pueden
 * leer respuestas de la API; sin ella se refleja cualquier origen, cómodo para
 * desarrollo y para abrir el frontend por file://.
 *
 * Nota: CORS limita quién *lee* la respuesta, no quién envía la petición; no es
 * una defensa contra CSRF. Esa se resuelve autenticando con el header
 * `Authorization` (que el navegador nunca adjunta solo) en vez de cookies.
 *
 * @returns {true|string[]} Valor para la opción `origin` de @fastify/cors.
 */
function corsOrigin() {
  const raw = process.env.CORS_ORIGINS?.trim();
  if (!raw) {
    // En producción, olvidar la variable dejaba la API abierta a cualquier
    // origen sin decir nada. Un deploy permisivo en silencio es peor que uno
    // que no arranca: el segundo se nota en el primer despliegue.
    if (process.env.NODE_ENV === "production") {
      throw new Error(
        "CORS_ORIGINS es obligatoria con NODE_ENV=production: sin ella la API " +
          "reflejaría cualquier origen. Defínela con la lista de orígenes " +
          "permitidos separados por comas (ver DEPLOY.md)."
      );
    }
    return true;
  }
  return raw
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);
}

/** Vida del caché del catálogo para el asistente. */
const CHAT_CATALOG_TTL_MS = 60_000;

/**
 * Envuelve una lectura en un caché corto: una pregunta al asistente hace hasta
 * tres vueltas y no hace falta leer la base en cada una. Se guarda la promesa,
 * así dos preguntas a la vez comparten la lectura; un fallo se descarta para
 * que la siguiente lo reintente.
 * @param {() => Promise<unknown>} load
 * @returns {() => Promise<unknown>}
 */
function cached(load) {
  let entry = null;
  return () => {
    if (entry && Date.now() < entry.until) return entry.promise;
    const current = { promise: load(), until: Date.now() + CHAT_CATALOG_TTL_MS };
    entry = current;
    current.promise.catch(() => {
      if (entry === current) entry = null;
    });
    return current.promise;
  };
}

/**
 * Crea y configura la app.
 *
 * `verifyGoogleToken` se separa del resto de opciones (que van a Fastify tal
 * cual) para poder inyectar un verificador falso desde los tests sin llamar
 * a los servidores reales de Google.
 * @param {object} [opts] Opciones de Fastify (p. ej. logger).
 * @param {(idToken: string) => Promise<object>} [opts.verifyGoogleToken]
 *   Verificador de ID tokens; por defecto se crea contra GOOGLE_CLIENT_ID.
 * @param {{ask?: Function|null, knowledge?: string, allow?: Function, catalog?: object|null}} [opts.chat]
 *   Piezas del asistente; los tests las reemplazan para no llamar a Gemini.
 * @param {object} [opts.storage] Almacenamiento de fotos; por defecto según el
 *   entorno (disco o Supabase). Las pruebas pasan uno en una carpeta temporal.
 * @param {(userId: number) => boolean} [opts.allowUpload] Límite de subidas.
 * @param {{enabled: boolean, send: Function}} [opts.mailer] Correo de los
 *   avisos; por defecto Resend si hay RESEND_API_KEY y MAIL_FROM, si no apagado.
 * @returns {import("fastify").FastifyInstance}
 */
export function buildApp(opts = {}) {
  const { verifyGoogleToken, chat = {}, storage = storageFromEnv(), allowUpload, mailer = mailerFromEnv(), ...fastifyOpts } = opts;
  const app = Fastify({ ajv: AJV_OPTIONS, ...fastifyOpts });

  app.register(cors, { origin: corsOrigin() });
  // Cabeceras de seguridad en toda respuesta. La API solo sirve JSON e
  // imágenes: que el navegador no adivine otro tipo, que no mande la URL a
  // terceros y que nadie la meta en un iframe. El panel añade su CSP encima.
  app.addHook("onSend", async (req, reply) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("X-Frame-Options", "DENY");
  });
  // Solo las rutas de fotos leen multipart; los límites cortan el archivo
  // antes de leerlo entero (ver photos.js).
  app.register(multipart, { limits: MULTIPART_LIMITS });

  // Nada de errores internos hacia el cliente. El handler por defecto de
  // Fastify responde 500 con `err.message`, que en un fallo de Prisma incluye
  // nombres de columnas y constraints: un mapa gratis del esquema para quien
  // sondee la API. El detalle se registra completo del lado del servidor, que
  // es donde sirve para depurar.
  app.setErrorHandler((err, request, reply) => {
    // Un cuerpo que no cumple el esquema de la ruta: 400 con un motivo en
    // español, sin los nombres internos que trae el mensaje de Ajv.
    if (err.validation) return reply.code(400).send({ error: validationMessage(err.validation) });
    const status = err.statusCode ?? 500;
    if (status >= 500) {
      request.log.error({ err }, "Error interno no controlado");
      return reply.code(500).send({ error: "Error interno del servidor." });
    }
    // Los 4xx sí llevan mensaje: los redacta la app para el cliente (validación,
    // credencial inválida) y no exponen nada del interior.
    return reply.code(status).send({ error: err.message });
  });

  // Sin GOOGLE_CLIENT_ID no hay contra qué verificar audience: se detecta acá
  // (una vez, al construir la app) en vez de fallar a mitad de una petición.
  const verify =
    verifyGoogleToken ??
    (process.env.GOOGLE_CLIENT_ID ? createGoogleVerifier(process.env.GOOGLE_CLIENT_ID) : null);

  // Salud del servicio: útil para monitoreo y para probar que está vivo.
  app.get("/api/health", async () => ({ status: "ok" }));

  // Verifica el ID token de Google en el servidor (el frontend solo lo
  // decodifica, sin comprobar firma) y registra/actualiza al usuario.
  // Éxito → { user }; token inválido/ausente → 401 sin detalle interno.
  // Un ID token de Google ronda 1–2 KB; 4096 deja margen sin abrir la puerta.
  app.post("/api/auth/google", { ...RATE.login, ...bodySchema({ credential: S.str(4096) }) }, async (req, reply) => {
    const credential = req.body?.credential;
    if (!credential) {
      return reply.code(401).send({ error: "Falta el credential de Google." });
    }
    if (!verify) {
      req.log.error("GOOGLE_CLIENT_ID no está configurado en el servidor.");
      return reply.code(500).send({ error: "Login con Google no disponible en el servidor." });
    }

    let payload;
    try {
      payload = await verify(credential);
    } catch {
      // No exponemos el motivo real (expirado, audience distinta, firma
      // inválida, …): de cara al cliente todo eso es "credential inválida".
      return reply.code(401).send({ error: "Credential de Google inválida." });
    }
    if (!payload?.sub) {
      return reply.code(401).send({ error: "Credential de Google inválida." });
    }

    const user = await upsertUser(payload);
    // La sesión propia: el frontend la guarda y la manda en vez del ID token,
    // que caduca en una hora (ver sessions.js).
    const { token, expiresAt } = await createSession(user.id);

    return {
      user: {
        sub: user.googleSub,
        name: user.name,
        email: user.email,
        picture: user.picture,
        // El personal no alquila (§2.1): el cliente lo sabe antes de intentar
        // pagar, en vez de enterarse por un 403 al final del checkout.
        staff: isStaff(user),
      },
      token,
      expiresAt,
    };
  });

  // Cerrar sesión: revoca el token que llega en la cabecera. Siempre 204, haya
  // o no sesión viva: el cliente borra su copia igual, y responder distinto
  // solo diría a un tercero si un token adivinado existía.
  app.post("/api/auth/logout", async (req, reply) => {
    const [esquema, token] = (req.headers.authorization ?? "").split(" ");
    if (esquema === "Bearer" && token) await revokeSession(token);
    return reply.code(204).send();
  });

  // Catálogo, taxonomía, ejemplares y pedidos. Las de lectura del catálogo son
  // públicas; el resto exige credencial y, las del local, una capacidad.
  const guards = createAuthGuards(verify);
  registerCatalogRoutes(app, guards, { storage });
  // Un solo límite de subidas por persona para todo lo que trae fotos.
  const uploads = allowUpload ?? createUploadLimiter({ perMinute: Number(process.env.UPLOADS_PER_MINUTE) || 30 });
  registerCatalogAdminRoutes(app, guards, { storage, allowUpload: uploads });
  registerReviewRoutes(app, guards, { storage, allowUpload: uploads });
  registerModerationRoutes(app, guards, { storage, mailer });
  registerNoticeRoutes(app, guards);
  registerItemRoutes(app, guards);
  registerOrderRoutes(app, guards, { mailer });
  registerPointsRoutes(app, guards);
  registerQuoteRoutes(app, guards);
  registerOperationRoutes(app, guards, { storage, mailer });
  registerTaxonomyAdminRoutes(app, guards);
  registerPricingAdminRoutes(app, guards);
  registerActivityRoutes(app, guards, { storage });

  // Panel de administración (fase 4): estáticos del mismo origen que la API,
  // así no necesita CORS ni conocer la URL de la API.
  registerAdminPanel(app);

  // Contador común de agua ahorrada (sección de impacto de la web). Pública.
  registerImpactRoutes(app);

  // Calendario del negocio (fines de semana y feriados cerrados). Pública.
  registerCalendarRoutes(app, guards);

  // Asistente informativo de la web. Sin GEMINI_API_KEY o sin documentos queda
  // apagado y la web no muestra la burbuja.
  registerChatRoutes(app, {
    ask: "ask" in chat
      ? chat.ask
      : process.env.GEMINI_API_KEY
        ? createGeminiAsk({
            apiKey: process.env.GEMINI_API_KEY,
            model: process.env.GEMINI_MODEL?.trim() || DEFAULT_GEMINI_MODEL,
          })
        : null,
    knowledge: chat.knowledge ?? loadKnowledge(),
    allow: chat.allow ?? createChatLimiter({
      perMinute: Number(process.env.CHAT_PER_MINUTE) || 8,
      perDay: Number(process.env.CHAT_PER_DAY) || 1000,
      perIpDay: Number(process.env.CHAT_PER_IP_DAY) || 100,
    }),
    // La herramienta lee el mismo catálogo público que `GET /api/products`.
    catalog: "catalog" in chat
      ? chat.catalog
      : { taxonomy: cached(() => getTaxonomy()), products: cached(() => listPublicProducts()) },
    totalMs: chat.totalMs,
  });

  return app;
}
