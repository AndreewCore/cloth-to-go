/**
 * Piezas compartidas de la capa HTTP: esquemas JSON de las rutas de escritura
 * y su traducción a mensajes en español.
 *
 * Los esquemas son la primera barrera: forma del cuerpo, tipos, longitudes
 * máximas y **ningún campo de más**. Las reglas de negocio (fechas hábiles,
 * taxonomía, permisos) siguen en los parsers de cada ruta, que dan el mensaje
 * preciso; el esquema solo corta lo que ningún cliente legítimo mandaría.
 */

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
