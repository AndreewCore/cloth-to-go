/**
 * Estados del ejemplar (§3 de DECISIONES): el sistema propone, la persona
 * confirma.
 *
 * - **Automático:** un pedido confirmado deja el ejemplar Reservado, y su
 *   anulación antes de la entrega lo devuelve a Disponible. No depende de que
 *   nadie se acuerde.
 * - **Manual:** todo lo físico (entregada, en lavado, disponible otra vez,
 *   desperfecto, retirada, perdida). Solo una persona sabe cómo volvió.
 *
 * Cada cambio, manual o automático, deja su entrada en la bitácora de prendas.
 */
import prisma from "./db.js";
import { CAPABILITY, hasCapability, httpError } from "./auth.js";
import { ITEM_STATUS, isoToDate, routeId } from "./catalog.js";
import { logItem } from "./logs.js";
import { todayISO } from "./dates.js";
import { bodySchema, S as T } from "./http.js";

const S = ITEM_STATUS;

/**
 * Cambios manuales permitidos, desde cada estado. Reservada no es destino de
 * nadie: la pone un pedido. En Alquiler tampoco: entregar es registrar la
 * entrega del pedido (día real, fotos, quién), que es de lo que dependen los
 * premios del cliente y si todavía puede anular. Perdida es final: una prenda
 * que aparece después es un caso para el admin, no un clic.
 */
const MANUAL = Object.freeze({
  [S.DISPONIBLE]: [S.EN_LAVADO, S.NO_ALQUILABLE, S.PERDIDA],
  [S.RESERVADA]: [S.PERDIDA],
  [S.EN_ALQUILER]: [S.EN_LAVADO, S.NO_ALQUILABLE, S.PERDIDA],
  [S.EN_LAVADO]: [S.DISPONIBLE, S.NO_ALQUILABLE, S.PERDIDA],
  [S.NO_ALQUILABLE]: [S.EN_LAVADO, S.DISPONIBLE, S.PERDIDA],
  [S.PERDIDA]: [],
});

/**
 * Estados a los que el mostrador puede mover a mano un ejemplar. El panel los
 * pide al servidor en vez de copiar la tabla, para que no haya dos versiones.
 * @param {string} status Estado actual.
 * @returns {string[]}
 */
export function manualTargets(status) {
  return MANUAL[status] ?? [];
}

const LAUNDRY_KINDS = ["PROPIO", "EXTERNO"];
const REASONS = ["DESPERFECTO", "RETIRADA"];

/**
 * Decide si un cambio manual de estado es válido y qué hay que guardar.
 *
 * Es pura (no toca la base) para poder probar la tabla entera sin pedidos.
 * Mostrador mueve lo físico; retirar, marcar perdida y devolver al catálogo
 * algo retirado es solo de Administración (§2.1).
 * @param {object} item Ejemplar actual (`status`, `unrentableReason`).
 * @param {object} req Cambio pedido.
 * @param {string} req.to Estado destino.
 * @param {string} [req.note] Observación.
 * @param {string} [req.reason] DESPERFECTO | RETIRADA, al pasar a No Alquilable.
 * @param {{kind: string, place: string}} [req.laundry] Al pasar a En Lavado.
 * @param {object} user Quien lo pide (con `capabilities`).
 * @returns {{error: string, status: number}|{data: object, laundry: object|null, note: string|null}}
 */
export function planTransition(item, { to, note, reason, laundry }, user) {
  const nota = typeof note === "string" && note.trim() ? note.trim().slice(0, 500) : null;
  if (!Object.values(S).includes(to)) return { status: 400, error: "Estado no válido." };
  if (!MANUAL[item.status].includes(to)) {
    return { status: 409, error: `No se puede pasar de ${item.status} a ${to}.` };
  }

  const admin = hasCapability(user, CAPABILITY.ADMINISTRACION);
  const saleDeRetirada = item.status === S.NO_ALQUILABLE && item.unrentableReason === "RETIRADA";
  if ((to === S.PERDIDA || saleDeRetirada) && !admin) {
    return { status: 403, error: "Solo la administración puede hacer este cambio." };
  }

  const data = { status: to, statusSince: new Date(), unrentableReason: null, laundryKind: null, laundryPlace: null };
  let lavado = null;

  if (to === S.NO_ALQUILABLE) {
    if (!REASONS.includes(reason)) return { status: 400, error: "Indica si es desperfecto o retirada." };
    if (reason === "RETIRADA" && !admin) {
      return { status: 403, error: "Solo la administración retira prendas del inventario." };
    }
    data.unrentableReason = reason;
  }
  if (to === S.EN_LAVADO) {
    // Sin estos dos datos «en lavado desde hace dos días» no le dice a nadie
    // a quién llamar (§3).
    const place = typeof laundry?.place === "string" ? laundry.place.trim().slice(0, 120) : "";
    if (!LAUNDRY_KINDS.includes(laundry?.kind) || !place) {
      return { status: 400, error: "En lavado exige quién lava (propio o externo) y dónde está la prenda." };
    }
    lavado = { kind: laundry.kind, place };
    data.laundryKind = lavado.kind;
    data.laundryPlace = lavado.place;
  }
  if ((to === S.NO_ALQUILABLE || to === S.PERDIDA) && !nota) {
    return { status: 400, error: "Este cambio necesita una observación que lo explique." };
  }
  return { data, laundry: lavado, note: nota };
}

/**
 * Indica si el ejemplar tiene una reserva viva que todavía no terminó. Es lo
 * que convierte un «disponible otra vez» en «reservada»: la prenda volvió al
 * local, pero ya tiene el siguiente cliente esperando.
 *
 * Se mira el FIN y no el inicio: si el cliente anterior devolvió tarde, la
 * reserva siguiente ya empezó sin la prenda y es la que más la espera.
 * @param {object} tx Transacción Prisma.
 * @param {number} itemId Ejemplar.
 * @param {number} [exceptOrderId] Pedido que no cuenta (el que se está anulando).
 * @returns {Promise<boolean>}
 */
async function hasPendingReservation(tx, itemId, exceptOrderId) {
  const n = await tx.orderItem.count({
    where: {
      itemId,
      releasedAt: null,
      end: { gte: isoToDate(todayISO()) },
      ...(exceptOrderId ? { orderId: { not: exceptOrderId } } : {}),
    },
  });
  return n > 0;
}

/**
 * Deja Reservados los ejemplares de un pedido recién creado.
 *
 * Solo toca los que están Disponibles: uno que está En Alquiler o En Lavado
 * sigue físicamente donde está, y pasará a Reservada cuando el mostrador lo
 * dé por disponible (ver `hasPendingReservation`).
 * @param {object} tx Transacción Prisma.
 * @param {object[]} items Ejemplares del pedido (filas de `items`).
 * @param {number} orderId Pedido.
 */
export async function reserveForOrder(tx, items, orderId) {
  for (const it of items) {
    if (it.status !== S.DISPONIBLE) continue;
    await tx.item.update({ where: { id: it.id }, data: { status: S.RESERVADA, statusSince: new Date() } });
    await logItem(tx, {
      itemId: it.id,
      from: S.DISPONIBLE,
      to: S.RESERVADA,
      orderId,
      note: `Reservada por el pedido #${orderId}`,
    });
  }
}

/**
 * Libera las reservas de un pedido anulado.
 *
 * Las filas se conservan (son historia) con `releasedAt`, que es lo que las
 * saca de la restricción de solape. Un ejemplar Reservado vuelve a Disponible
 * solo (§3, excepción automática): no llegó a manos del cliente, así que no
 * hay nada físico que comprobar — salvo que otro pedido lo espere.
 * @param {object} tx Transacción Prisma.
 * @param {number} orderId Pedido anulado.
 */
export async function releaseForOrder(tx, orderId) {
  await tx.orderItem.updateMany({ where: { orderId, releasedAt: null }, data: { releasedAt: new Date() } });
  const filas = await tx.orderItem.findMany({ where: { orderId }, include: { item: true } });
  for (const { item } of filas) {
    if (item.status !== S.RESERVADA) continue;
    if (await hasPendingReservation(tx, item.id, orderId)) continue;
    await tx.item.update({ where: { id: item.id }, data: { status: S.DISPONIBLE, statusSince: new Date() } });
    await logItem(tx, {
      itemId: item.id,
      from: S.RESERVADA,
      to: S.DISPONIBLE,
      orderId,
      note: `Anulación del pedido #${orderId}`,
    });
  }
}

/**
 * Aplica un cambio manual de estado dentro de una transacción: valida con
 * `planTransition()`, convierte «Disponible» en «Reservada» si un pedido la
 * espera y deja su entrada en la bitácora. Lo comparten el cambio suelto y el
 * cambio en lote, para que no haya dos versiones de la regla.
 * @param {object} tx Transacción Prisma.
 * @param {number} id Ejemplar.
 * @param {object} body `{to, note, reason, laundry}`.
 * @param {object} user Quien lo pide.
 * @returns {Promise<object>} Ejemplar actualizado.
 * @throws {Error} 404/409/400/403 con el motivo.
 */
async function applyTransition(tx, id, body, user) {
  const item = await tx.item.findUnique({ where: { id }, include: { product: { select: { name: true } } } });
  if (!item) throw httpError(404, "Ejemplar no encontrado.");

  const plan = planTransition(item, body ?? {}, user);
  if (plan.error) throw httpError(plan.status, plan.error);

  if (plan.data.status === S.DISPONIBLE && (await hasPendingReservation(tx, id))) {
    plan.data.status = S.RESERVADA;
  }
  // Condición sobre el estado leído: si otro mostrador lo movió entre medias,
  // este cambio se basaba en algo que ya no es cierto.
  const { count } = await tx.item.updateMany({ where: { id, status: item.status }, data: plan.data });
  if (count === 0) throw httpError(409, "El ejemplar cambió de estado mientras tanto; vuelve a cargarlo.");

  await logItem(tx, {
    itemId: id,
    from: item.status,
    to: plan.data.status,
    actorId: user.id,
    note: plan.note,
    laundry: plan.laundry,
  });
  return tx.item.findUnique({ where: { id } });
}

/** Ejemplares que admite un cambio en lote: lo que cabe en una tanda de lavado. */
const BATCH_MAX = 50;

/**
 * Registra las rutas del mostrador sobre ejemplares.
 * @param {import("fastify").FastifyInstance} app Instancia Fastify.
 * @param {{requireCapability: Function}} guards preHandlers de autorización.
 */
export function registerItemRoutes(app, { requireCapability }) {
  // Ficha interna del ejemplar con su bitácora, del más reciente al más viejo.
  app.get(
    "/api/items/:id",
    { preHandler: requireCapability(CAPABILITY.MOSTRADOR, CAPABILITY.INVENTARIO) },
    async (req) => {
      const id = routeId(req.params.id, "Ejemplar");
      const item = await prisma.item.findUnique({
        where: { id },
        include: {
          product: { select: { id: true, name: true } },
          logs: { orderBy: { id: "desc" }, include: { actor: { select: { name: true } } } },
        },
      });
      if (!item) throw httpError(404, "Ejemplar no encontrado.");
      return item;
    },
  );

  // Cambio manual de estado. La tabla de permitidos y los permisos finos van
  // en planTransition(); aquí solo se aplica y se anota, en una transacción.
  app.post(
    "/api/items/:id/status",
    { preHandler: requireCapability(CAPABILITY.MOSTRADOR), ...bodySchema({ to: T.str(40), note: T.note, reason: T.str(40), laundry: T.obj }) },
    async (req) => {
      const id = routeId(req.params.id, "Ejemplar");
      return prisma.$transaction((tx) => applyTransition(tx, id, req.body, req.user));
    },
  );

  // Cambio en lote (sacar del lavado varias, mandar varias a lavado): todo o
  // nada. Si una sola prenda no puede, no se mueve ninguna y se dice cuál, para
  // que la bitácora nunca quede con media tanda.
  app.post(
    "/api/items/status-batch",
    { preHandler: requireCapability(CAPABILITY.MOSTRADOR), ...bodySchema({ to: T.str(40), note: T.note, reason: T.str(40), laundry: T.obj, ids: T.ids(50) }) },
    async (req) => {
      const { ids, ...cambio } = req.body ?? {};
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > BATCH_MAX
        || !ids.every((n) => Number.isInteger(n) && n > 0) || new Set(ids).size !== ids.length) {
        throw httpError(400, `Elige entre 1 y ${BATCH_MAX} prendas distintas.`);
      }
      return prisma.$transaction(async (tx) => {
        const hechos = [];
        for (const id of ids) {
          try {
            hechos.push(await applyTransition(tx, id, cambio, req.user));
          } catch (err) {
            const it = await tx.item.findUnique({ where: { id }, include: { product: { select: { name: true } } } });
            const quien = it ? `${it.product.name} (${it.code ?? `#${id}`})` : `#${id}`;
            throw httpError(err.statusCode ?? 409, `${quien}: ${err.message} No se movió ninguna.`);
          }
        }
        return { items: hechos };
      });
    },
  );
}
