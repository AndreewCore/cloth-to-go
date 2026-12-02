/**
 * Piezas compartidas de la capa HTTP: esquemas JSON de las rutas de escritura
 * y su traducción a mensajes en español.
 *
 * Los esquemas son la primera barrera: forma del cuerpo, tipos, longitudes
 * máximas y **ningún campo de más**. Las reglas de negocio (fechas hábiles,
 * taxonomía, permisos) siguen en los parsers de cada ruta, que dan el mensaje
 * preciso; el esquema solo corta lo que ningún cliente legítimo mandaría.
 */

import { createHash } from "node:crypto";

/** Fecha `YYYY-MM-DD`, la única forma en que viajan los días. */
export const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Esquemas sueltos para componer cuerpos. */
export const S = {
  /** Texto con tope de longitud. */
  str: (max) => ({ type: "string", maxLength: max }),
  /** Texto o null. */
  strOrNull: (max) => ({ type: ["string", "null"], maxLength: max }),
  /** Fecha `YYYY-MM-DD`. */
  date: { type: "string", maxLength: 10 },
  /** Id numérico de la base. */
  id: { type: "integer", minimum: 1 },
  /** Id numérico o null (premio opcional). */
  idOrNull: { type: ["integer", "null"], minimum: 1 },
  /** Lista de ids con tope. */
  ids: (max) => ({ type: "array", maxItems: max, items: { type: "integer" } }),
  /** Lista de textos cortos con tope. */
  strs: (max, len = 60) => ({ type: "array", maxItems: max, items: { type: "string", maxLength: len } }),
  /** Número finito (el parser fija el rango). */
  num: { type: "number" },
  /** Número o null. */
  numOrNull: { type: ["number", "null"] },
  bool: { type: "boolean" },
  /** Objeto libre que valida su parser (medidas, destino de lavado). */
  obj: { type: ["object", "null"] },
  /** Observación del personal, igual tope que en la bitácora. */
  note: { type: "string", maxLength: 500 },
};

/**
 * Esquema de ruta con el cuerpo cerrado a las propiedades dadas.
 * @param {Record<string, object>} properties Campos admitidos.
 * @param {string[]} [required] Campos obligatorios para el esquema; los
 *   parsers ya exigen los suyos con mejor mensaje, así que casi nunca hace falta.
 * @returns {{schema: {body: object}}} Para mezclar en las opciones de la ruta.
 */
export function bodySchema(properties, required = []) {
  // Sin `type: "object"`: anular o cobrar se piden sin cuerpo, y Ajv
  // rechazaría ese `undefined`. Un cuerpo que no es objeto no trae campos que
  // revisar aquí, y el parser de la ruta lo rechaza con su propio mensaje.
  return { schema: { body: { additionalProperties: false, properties, required } } };
}

/** Opciones de Ajv: sin convertir tipos ni quitar campos en silencio. */
export const AJV_OPTIONS = {
  customOptions: {
    // Por defecto Fastify BORRA los campos de más y convierte "5" en 5: un
    // cuerpo raro pasaría como bueno. Aquí se rechaza.
    removeAdditional: false,
    coerceTypes: false,
    allErrors: false,
  },
};

/**
 * Convierte el primer error de validación de Fastify en un mensaje en
 * español que no nombra rutas internas del esquema.
 * @param {Array<{keyword: string, instancePath: string, params: object}>} errores
 * @returns {string}
 */
export function validationMessage(errores) {
  const e = errores?.[0];
  if (!e) return "Datos no válidos.";
  const campo = e.instancePath.replace(/^\//, "").replaceAll("/", ".");
  const nombre = campo ? `«${campo}»` : "El cuerpo";
  switch (e.keyword) {
    case "additionalProperties":
      return `Campo no admitido: «${e.params.additionalProperty}».`;
    case "maxLength":
      return `${nombre} pasa de ${e.params.limit} caracteres.`;
    case "maxItems":
      return `${nombre} no admite más de ${e.params.limit} elementos.`;
    case "required":
      return `Falta el campo «${e.params.missingProperty}».`;
    case "type":
      return `${nombre} no tiene el tipo esperado.`;
    case "minimum":
      return `${nombre} no es válido.`;
    default:
      return "Datos no válidos.";
  }
}

/**
 * Clave de límite por sesión: el hash de la credencial que trae la petición,
 * o la IP si no trae ninguna. El límite se comprueba antes de autenticar
 * (`onRequest`), así que todavía no hay `req.user`; la credencial identifica
 * igual a la sesión y no se guarda en claro en el contador.
 * @param {import("fastify").FastifyRequest} req
 * @returns {string}
 */
export function sessionKey(req) {
  const auth = req.headers.authorization;
  return auth ? `s:${createHash("sha256").update(auth).digest("hex").slice(0, 32)}` : `ip:${req.ip}`;
}

/** Entero de una variable de entorno, o el valor por defecto. */
const envInt = (name, fallback) => Number(process.env[name]) || fallback;

/** Mensaje del 429: cuánto falta, sin decir nada del límite en sí. */
const tooMany = (ms) => `Demasiadas peticiones seguidas. Prueba de nuevo en ${Math.max(1, Math.ceil(ms / 1000))} s.`;

/**
 * Gancho `onRequest` que limita peticiones en ventana deslizante, en memoria.
 *
 * Va en las opciones de la ruta (`...RATE.x`), no como plugin: las rutas se
 * declaran en `buildApp()` antes de que carguen los plugins, y un gancho
 * `onRoute` de plugin no las vería. En memoria basta, como en el asistente y
 * las subidas: hay un solo proceso, y reiniciar solo regala unas peticiones.
 * Cada ruta lleva su propio contador: la clave incluye la ruta.
 * @param {{max: number, windowMs?: number, key?: (req: object) => string, now?: () => number}} cfg
 * @returns {(req: object, reply: object) => Promise<void>} Lanza 429 al pasarse.
 */
export function rateLimitHook({ max, windowMs = 60_000, key = (req) => `ip:${req.ip}`, now = Date.now }) {
  const hits = new Map();
  return async (req) => {
    const t = now();
    // Poda: sin ella, cada IP o sesión que pasó alguna vez se queda para siempre.
    if (hits.size > 1000) {
      for (const [k, ts] of hits) if (!ts.some((x) => t - x < windowMs)) hits.delete(k);
    }
    const k = `${req.routeOptions?.url ?? req.url}|${key(req)}`;
    const recientes = (hits.get(k) ?? []).filter((x) => t - x < windowMs);
    if (recientes.length >= max) {
      hits.set(k, recientes);
      const err = new Error(tooMany(windowMs - (t - recientes[0])));
      err.statusCode = 429;
      throw err;
    }
    recientes.push(t);
    hits.set(k, recientes);
  };
}

/**
 * Límites por ruta, para mezclar en sus opciones con `...RATE.x`.
 * - `login`: por IP. Cada intento crea una sesión y llama a Google.
 * - `quote`: por IP. Pública y con consultas a la base; el carrito recotiza
 *   al cambiar fechas o modos, de ahí el margen.
 * - `write`: por sesión. Lo que un cliente escribe: pedidos, anular, cambiar
 *   la devolución, reseñas, reportes, canjes y avisos.
 * Los topes se leen del entorno al cargar el módulo (`RATE_*_PER_MINUTE`).
 */
export const RATE = {
  login: { onRequest: rateLimitHook({ max: envInt("RATE_LOGIN_PER_MINUTE", 10) }) },
  quote: { onRequest: rateLimitHook({ max: envInt("RATE_QUOTE_PER_MINUTE", 60) }) },
  write: { onRequest: rateLimitHook({ max: envInt("RATE_WRITE_PER_MINUTE", 20), key: sessionKey }) },
};

/** Topes vigentes, para las pruebas y el arranque. */
export const RATE_MAX = {
  login: envInt("RATE_LOGIN_PER_MINUTE", 10),
  quote: envInt("RATE_QUOTE_PER_MINUTE", 60),
  write: envInt("RATE_WRITE_PER_MINUTE", 20),
};
