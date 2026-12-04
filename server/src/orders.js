/**
 * Rutas de pedidos y del libro de cargos.
 *
 * La regla que gobierna el archivo: **el cliente propone, el servidor decide**.
 * El checkout manda qué prendas, qué fechas y qué modo de entrega; ningún
 * importe que llegue en el cuerpo se usa jamás. Un importe enviado por el
 * cliente es una sugerencia hostil — se abre la consola y se cambia.
 *
 * Va en su propio módulo (y no en app.js) porque son seis rutas con reglas de
 * negocio propias: dejarlas dentro doblaba el archivo de arranque, que hasta
 * ahora se lee de un vistazo.
 */
import prisma from "./db.js";
import {
  cancellationCharges,
  depositReleaseCharge,
  paymentStatus,
  returnChangeAdjustment,
  CHARGE_STATUS,
  discountCents,
  discountCharge,
  heldDepositCents,
  retentionCharges,
  revenueCents,
  totalCents,
  validateOrderVocabulary,
  validateOrderAddresses,
} from "./ledger.js";
import { DELIVERY, RETURN_TO, rentalDays } from "./pricing.js";
import { CAPABILITY, hasCapability, httpError, isStaff } from "./auth.js";
import { assertRentable, isoToDate, pricedItem } from "./catalog.js";
import { releaseForOrder, reserveForOrder } from "./items.js";
import { FINANCE_EVENT, logFinance } from "./logs.js";
import { fmtDayEs, isBusinessDay, returnByDate, todayISO } from "./dates.js";
import { holidaySet } from "./calendar.js";
import { rewardById, rewardDiscountCents } from "./rewards.js";
import { priceOrder } from "./quote.js";
import { countsForRewards, isDelivered, lockUser, revokeOrderRewards, settleRewards } from "./points.js";
import { createNotice, deliverNotice, depositText, noShowText } from "./notices.js";
import { RETENTION_CASES, retainedCents, retentionPercent } from "./retention.js";
import { disabledMailer } from "./mail.js";
import { bodySchema, S, RATE } from "./http.js";

/** Formato de fecha que acepta la API: día de calendario, sin hora ni zona. */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Convierte un pedido de la base en la respuesta que ve el cliente.
 *
 * Los totales van **derivados del ledger**, nunca almacenados: `total` es la
 * suma de las líneas vivas, `revenue` la misma suma sin el depósito (que es
 * dinero en custodia, no facturación) y `status` sale de si queda algo
 * pendiente de cobro.
 * @param {object} order Pedido con `items` y `charges` incluidos.
 * @returns {object} Pedido para la API, con importes en USD y en centavos.
 */
export function orderToApi(order) {
  const charges = order.charges ?? [];
  return {
    id: order.id,
    start: order.start,
    end: order.end,
    // Hasta cuándo puede devolver sin costo extra (§6.0). Es el final de la
    // reserva y no se recalcula: si mañana cambian los feriados, la fecha que
    // se le prometió al cliente no se mueve.
    returnBy: order.items?.[0]?.end ? order.items[0].end.toISOString().slice(0, 10) : order.end,
    days: rentalDays(order.start, order.end),
    delivery: order.delivery,
    ret: order.ret,
    shipAddr: order.shipAddr,
    retAddr: order.retAddr,
    pay: order.pay,
    createdAt: order.createdAt,
    cancelledAt: order.cancelledAt,
    // `items` sigue siendo la lista de modelos, que es como el frontend guarda
    // un pedido; `itemIds` dice qué ejemplares concretos se reservaron.
    items: (order.items ?? []).map((i) => i.item.productId),
    itemIds: (order.items ?? []).map((i) => i.itemId),
    status: order.cancelledAt ? "cancelled" : paymentStatus(charges),
    // Cuándo el local registró la primera entrega; null = todavía «Reservado».
    // De esto dependen la etiqueta del cliente, si puede anular y sus premios.
    deliveredAt: firstDelivery(order.items),
    // Por ejemplar: el día real en que salió y en que volvió.
    lines: (order.items ?? []).map((i) => ({
      itemId: i.itemId,
      deliveredOn: i.deliveredOn ? i.deliveredOn.toISOString().slice(0, 10) : null,
      returnedOn: i.returnedOn ? i.returnedOn.toISOString().slice(0, 10) : null,
    })),
    // Premio aplicado y lo que rebaja hoy (las líneas DISCOUNT, en positivo).
    couponId: order.coupon?.id ?? null,
    discountCents: discountCents(charges),
    // Puntos que gana al entregarse y si ya entraron al saldo. Se acreditan
    // en cuanto el pedido cuenta (settleRewards corre antes de listar), así que
    // "acreditado" se deriva de la misma regla y no hace falta otra consulta.
    points: order.pointsEarned ?? 0,
    pointsCredited: (order.pointsEarned ?? 0) > 0 && countsForRewards(order),
    totalCents: totalCents(charges),
    total: totalCents(charges) / 100,
    revenueCents: revenueCents(charges),
    depositHeldCents: heldDepositCents(charges),
    charges: charges.map((c) => ({
      id: c.id,
      type: c.type,
      amountCents: c.amountCents,
      amount: c.amountCents / 100,
      status: c.status,
      method: c.method,
      itemId: c.itemId,
      note: c.note,
      createdAt: c.createdAt,
    })),
  };
}

/**
 * Confirma que entró el dinero pendiente de un pedido. Cambia el ESTADO de las
 * líneas, no su importe: la línea sigue diciendo lo mismo, lo que cambia es que
 * ese dinero ya entró. La usan «Confirmar cobro» y la entrega con cobro.
 * @param {object} tx Transacción Prisma.
 * @param {object} order Pedido con `charges` y `pay`.
 * @param {number} actorId Quién confirma (Caja).
 * @returns {Promise<number>} Centavos confirmados; 0 si no había nada.
 */
export async function settlePending(tx, order, actorId) {
  const cents = order.charges.filter((c) => c.status === CHARGE_STATUS.PENDING).reduce((s, c) => s + c.amountCents, 0);
  const { count } = await tx.charge.updateMany({
    where: { orderId: order.id, status: CHARGE_STATUS.PENDING },
    data: { status: CHARGE_STATUS.SETTLED },
  });
  if (!count) return 0;
  await logFinance(tx, {
    kind: FINANCE_EVENT.COBRO_CONFIRMADO,
    actorId,
    orderId: order.id,
    amountCents: cents,
    note: `Cobro confirmado en ${order.pay === "cash" ? "efectivo" : "caja"}`,
  });
  return cents;
}

/**
 * Primera entrega registrada de un pedido.
 * @param {{deliveredAt: Date|null}[]} [items] Líneas del pedido.
 * @returns {Date|null}
 */
function firstDelivery(items = []) {
  const fechas = items.map((i) => i.deliveredAt).filter(Boolean).sort((a, b) => a - b);
  return fechas[0] ?? null;
}

/** Qué relaciones hay que traer para poder derivar los totales. */
export const CON_LINEAS = {
  items: { include: { item: { select: { productId: true } } }, orderBy: { id: "asc" } },
  charges: { orderBy: { id: "asc" } },
  coupon: { select: { id: true, rewardId: true } },
};

/**
 * Busca un pedido y comprueba que quien pregunta puede verlo.
 *
 * 404 tanto si no existe como si es de otro: decirle a un extraño "existe pero
 * no es tuyo" ya le confirma que existe, y con los ids correlativos eso permite
 * contar los pedidos del negocio pidiéndolos uno a uno.
 * @param {number} id Id del pedido.
 * @param {object} user Usuario autenticado.
 * @param {boolean} [admin=false] Si puede ver pedidos ajenos.
 * @returns {Promise<object>} Pedido con líneas.
 */
async function findOrderFor(id, user, admin = false) {
  // Un id que no es número no llega a Prisma: `findUnique({ where: { id: NaN } })`
  // revienta con un 500, y "/api/orders/abc" es entrada del cliente, no un fallo
  // del servidor.
  if (!Number.isInteger(id)) throw httpError(404, "Pedido no encontrado.");
  const order = await prisma.order.findUnique({ where: { id }, include: CON_LINEAS });
  if (!order || (!admin && order.userId !== user.id)) {
    throw httpError(404, "Pedido no encontrado.");
  }
  return order;
}

/**
 * Valida el cuerpo de un pedido nuevo y devuelve sus datos ya normalizados.
 * @param {object} body Cuerpo de la petición.
 * @returns {object} Datos del pedido listos para el ledger.
 */
function parseOrderBody(body) {
  const { start, end, delivery, ret, pay } = body ?? {};

  const vocabulario = validateOrderVocabulary({ delivery, ret, pay });
  if (vocabulario) throw httpError(400, vocabulario);

  const direcciones = validateOrderAddresses({
    delivery,
    ret,
    shipAddr: body?.shipAddr,
    retAddr: body?.retAddr,
  });
  if (direcciones) throw httpError(400, direcciones);

  if (!ISO_DATE.test(start ?? "") || !ISO_DATE.test(end ?? "")) {
    throw httpError(400, "Las fechas deben venir como YYYY-MM-DD.");
  }
  if (end < start) throw httpError(400, "La devolución no puede ser anterior al inicio.");
  if (start < todayISO()) throw httpError(400, "El alquiler no puede empezar en el pasado.");

  const items = body?.items;
  if (!Array.isArray(items) || items.length === 0) {
    throw httpError(400, "El pedido no lleva ninguna prenda.");
  }
  if (!items.every((id) => Number.isInteger(id))) {
    throw httpError(400, "Las prendas se identifican por el id numérico del ejemplar.");
  }
  // El premio viaja como id, nunca como importe: el descuento lo calcula el
  // servidor (§2 de PENDIENTE). Opcional.
  const couponId = body?.couponId ?? null;
  if (couponId !== null && !Number.isInteger(couponId)) {
    throw httpError(400, "El premio se identifica por su id numérico.");
  }
  if (new Set(items).size !== items.length) {
    // Un ejemplar es una pieza física: pedirlo dos veces no es un pedido de
    // dos unidades, es un error que además cobraría doble.
    throw httpError(400, "El pedido repite un ejemplar, y cada ejemplar es único.");
  }

  return {
    items,
    couponId,
    start,
    end,
    delivery,
    ret,
    pay,
    // La dirección solo se guarda cuando el modo la necesita: retirar en el
    // local no requiere saber dónde vive el cliente, y guardar un dato personal
    // que no hace falta es una fuga esperando a que alguien la lea.
    // Se guardan recortadas: los espacios de los extremos no son parte de la
    // dirección, y sin recortar "  " pasaría por dirección de dos caracteres.
    shipAddr: delivery === DELIVERY.SHIP ? body.shipAddr.trim() : null,
    retAddr: ret === RETURN_TO.HOME ? body.retAddr.trim() : null,
  };
}

/**
 * Ejemplares que ya tienen una reserva viva solapada con `[start, end]`.
 *
 * Es solo la comprobación amable, para responder con un mensaje claro en el
 * caso normal. La defensa de verdad es la restricción de exclusión de la base
 * (`order_items_sin_solape`): dos checkouts simultáneos pasan los dos esta
 * consulta, pero solo uno pasa la restricción (ver `isOverlapViolation`).
 * Extremos inclusivos, como la restricción: devolver el día X ocupa el día X.
 * @param {object} tx Transacción Prisma.
 * @param {number[]} itemIds Ejemplares pedidos.
 * @param {string} start Inicio (`YYYY-MM-DD`).
 * @param {string} end Devolución (`YYYY-MM-DD`).
 * @returns {Promise<boolean>}
 */
async function overlapsLiveReservation(tx, itemIds, start, end) {
  const n = await tx.orderItem.count({
    where: {
      itemId: { in: itemIds },
      releasedAt: null,
      start: { lte: isoToDate(end) },
      end: { gte: isoToDate(start) },
    },
  });
  return n > 0;
}

/**
 * Reconoce el error de Postgres por la restricción de solape (SQLSTATE 23P01).
 *
 * Prisma no tiene un código propio para las restricciones de exclusión y lo
 * entrega como error desconocido con el texto de Postgres; se mira el nombre
 * de la restricción para no confundirlo con ningún otro fallo.
 * @param {unknown} err Error capturado.
 * @returns {boolean}
 */
export function isOverlapViolation(err) {
  const texto = `${err?.message ?? ""} ${JSON.stringify(err?.meta ?? {})}`;
  return texto.includes("order_items_sin_solape") || texto.includes("23P01");
}

/**
 * Registra las rutas de pedidos.
 * @param {import("fastify").FastifyInstance} app Instancia Fastify.
 * @param {object} guards preHandlers de autenticación.
 * @param {Function} guards.requireUser Exige usuario autenticado.
 * @param {Function} guards.requireCapability Fabrica el guard de una capacidad.
 * @param {{mailer?: object}} [deps] Correo de los avisos al cliente.
 */
export function registerOrderRoutes(app, { requireUser, requireCapability }, { mailer = disabledMailer } = {}) {
  const requireCaja = requireCapability(CAPABILITY.CAJA);

  // Pedidos del usuario autenticado, del más reciente al más antiguo.
  app.get("/api/orders", { preHandler: requireUser }, async (req) => {
    // Liquida antes de listar: así `pointsCredited` dice la verdad del saldo.
    await settleRewards(prisma, req.user.id);
    const pedidos = await prisma.order.findMany({
      where: { userId: req.user.id },
      include: CON_LINEAS,
      orderBy: { id: "desc" },
    });
    return pedidos.map(orderToApi);
  });

  // Crear pedido: el servidor calcula TODOS los importes desde el catálogo.
  app.post("/api/orders", { ...RATE.write, preHandler: requireUser, ...bodySchema({ items: S.ids(50), start: S.date, end: S.date, delivery: S.str(20), ret: S.str(20), shipAddr: S.str(1000), retAddr: S.str(1000), pay: S.str(20), couponId: S.idOrNull }) }, async (req, reply) => {
    // Un cliente no puede ser trabajador (§2.1): la cuenta del personal no
    // alquila. Así ninguna acción de caja recae nunca sobre un pedido propio.
    if (isStaff(req.user)) {
      throw httpError(403, "Las cuentas del personal no pueden alquilar; usa una cuenta de cliente.");
    }
    const datos = parseOrderBody(req.body);

    // Sin retiros ni devoluciones en fin de semana ni feriado (§6.0). El
    // calendario del cliente ya los deshabilita; esto es la comprobación real.
    const feriados = await holidaySet();
    if (!isBusinessDay(datos.start, feriados) || !isBusinessDay(datos.end, feriados)) {
      throw httpError(400, "El local no atiende ese día: elige un día hábil para retirar y devolver.");
    }
    // La prenda queda reservada hasta el cierre de la ventana, no hasta el día
    // elegido: el cliente puede quedársela sin costo extra hasta entonces, y
    // otro alquiler que empiece antes se quedaría sin ella.
    const returnBy = returnByDate(datos.start, datos.end, feriados);

    const crear = () => prisma.$transaction(async (tx) => {
      // Los ejemplares y su modelo se leen de la BASE, no del cuerpo: el precio
      // sale de `value`, y aceptar el del cliente sería regalarle la tarifa.
      const items = await tx.item.findMany({
        where: { id: { in: datos.items } },
        include: { product: { include: { materialRef: true } } },
      });
      if (items.length !== datos.items.length) {
        throw httpError(400, "Alguna de las prendas no existe en el catálogo.");
      }
      assertRentable(items, datos.start, feriados);
      if (items.some((i) => i.product.pricing !== "CTG")) {
        // Las tarifas de socio llegan con la fase 6; hasta entonces el servidor
        // no sabe cotizarlas y no cobra algo que no sabe cotizar.
        throw httpError(409, "Alguna de las prendas no está disponible.");
      }
      if (await overlapsLiveReservation(tx, datos.items, datos.start, returnBy)) {
        throw httpError(409, "Alguna de las prendas ya está reservada para esas fechas.");
      }

      // Mismo orden que pidió el cliente: las líneas RENTAL salen en ese orden.
      const porId = new Map(items.map((i) => [i.id, i]));
      const ordenados = datos.items.map((id) => porId.get(id));
      // El mismo cálculo que enseña la cotización (quote.js): lo que se cobra
      // no puede separarse de lo que se mostró, porque no hay dos cálculos.
      // Un premio que no rebaja nada NO se consume: el pedido sale sin él y la
      // respuesta dice por qué; uno que ya no existe para esta cuenta, 409.
      const { lineas, cupon, couponIssue, couponMissing, pointsEarned } =
        await priceOrder(tx, { ...datos, items: ordenados }, req.user.id);
      if (couponMissing) throw httpError(409, "Ese premio ya no está disponible.");

      const order = await tx.order.create({
        data: {
          userId: req.user.id,
          start: datos.start,
          end: datos.end,
          delivery: datos.delivery,
          ret: datos.ret,
          shipAddr: datos.shipAddr,
          retAddr: datos.retAddr,
          pay: datos.pay,
          pointsEarned,
          items: {
            create: datos.items.map((itemId) => ({
              itemId,
              start: isoToDate(datos.start),
              end: isoToDate(returnBy),
            })),
          },
          charges: { create: lineas },
        },
        include: CON_LINEAS,
      });
      if (cupon) {
        // Condicional: dos checkouts simultáneos con el mismo cupón pasan los
        // dos la lectura de arriba, pero solo uno lo encuentra libre aquí.
        const { count } = await tx.coupon.updateMany({
          where: { id: cupon.id, usedInOrderId: null, revokedAt: null },
          data: { usedInOrderId: order.id },
        });
        if (count === 0) throw httpError(409, "Ese premio ya no está disponible.");
      }
      await reserveForOrder(tx, ordenados, order.id);
      const creado = await tx.order.findUnique({ where: { id: order.id }, include: CON_LINEAS });
      return { order: creado, couponIssue };
    });

    try {
      const { order, couponIssue } = await crear();
      return reply.code(201).send({ ...orderToApi(order), couponIssue });
    } catch (err) {
      // Otro checkout ganó la carrera entre la comprobación y la escritura.
      if (isOverlapViolation(err)) {
        throw httpError(409, "Alguna de las prendas ya está reservada para esas fechas.");
      }
      throw err;
    }
  });

  // Cambiar el modo de devolución: NO edita la línea anterior, añade el ajuste.
  app.patch("/api/orders/:id/return", { ...RATE.write, preHandler: requireUser, ...bodySchema({ ret: S.str(20), retAddr: S.strOrNull(1000) }) }, async (req) => {
    const id = Number(req.params.id);
    // Ownership antes de abrir la transacción: un pedido ajeno es 404 sin
    // bloquear nada.
    await findOrderFor(id, req.user);

    const { ret } = req.body ?? {};
    if (!Object.values(RETURN_TO).includes(ret)) {
      throw httpError(400, "Modo de devolución no válido.");
    }

    // Todo lo que sigue va bajo el bloqueo del usuario y relee el pedido: dos
    // PATCH simultáneos leerían el mismo `ret` viejo y cada uno añadiría su
    // ajuste, cobrando (o devolviendo) dos veces el mismo cambio.
    return prisma.$transaction(async (tx) => {
      await lockUser(tx, req.user.id);
      const order = await tx.order.findUnique({ where: { id }, include: CON_LINEAS });
      return changeReturnMode(tx, order, ret, req.body.retAddr);
    });
  });

  /**
   * Aplica el cambio de modo de devolución a un pedido ya bloqueado.
   *
   * Se rechaza cuando alguna prenda ya volvió: el modo de devolución ya se
   * cumplió, y cambiarlo después solo serviría para revertir el cargo del
   * envío que el negocio ya hizo.
   * @param {object} tx Transacción Prisma (con `lockUser` ya hecho).
   * @param {object} order Pedido releído dentro de la transacción, con líneas.
   * @param {string} ret Modo nuevo (`RETURN_TO`).
   * @param {string|undefined} retAddrBody Dirección que trae la petición.
   * @returns {Promise<object>} Pedido actualizado en formato de API.
   */
  async function changeReturnMode(tx, order, ret, retAddrBody) {
    const id = order.id;
    if (order.cancelledAt) throw httpError(409, "El pedido está anulado.");
    if (order.items.some((l) => l.receivedAt)) {
      throw httpError(409, "Las prendas ya se devolvieron: el modo de devolución no se puede cambiar.");
    }

    // La dirección puede venir en la petición o heredarse de la que ya tenía el
    // pedido; se valida la que va a quedar guardada, no la que llegó. Sin esto,
    // pasar a domicilio un pedido que se retiraba en el local dejaba un envío
    // sin dirección: el modo cambia, el cargo se genera y no hay dónde llevarlo.
    const retAddr = ret === RETURN_TO.HOME ? (retAddrBody ?? order.retAddr) : null;
    const errorAddr = validateOrderAddresses({ ret, retAddr });
    if (errorAddr) throw httpError(400, errorAddr);

    const lineas = [];
    const ajuste = returnChangeAdjustment(order.ret, ret, order.pay);
    if (ajuste) lineas.push(ajuste);

    // Un premio de envío deja de valer si la devolución pasa al local (y al
    // revés): se revalora con el modo nuevo y la diferencia va en otra línea
    // DISCOUNT, sin tocar la anterior.
    if (order.coupon) {
      const rw = rewardById(order.coupon.rewardId);
      const items = await tx.item.findMany({
        where: { id: { in: order.items.map((i) => i.itemId) } },
        include: { product: { include: { materialRef: true } } },
      });
      const ctx = { items: items.map(pricedItem), days: rentalDays(order.start, order.end), delivery: order.delivery, ret };
      const delta = rewardDiscountCents(rw, ctx) - discountCents(order.charges);
      if (delta !== 0) lineas.push(discountCharge(delta, order.pay, `Premio revalorado: cambio de devolución`));
    }

    const actualizado = await tx.order.update({
      where: { id },
      data: {
        ret,
        retAddr: retAddr === null ? null : retAddr.trim(),
        ...(lineas.length ? { charges: { create: lineas } } : {}),
      },
      include: CON_LINEAS,
    });
    return orderToApi(actualizado);
  }

  // Solo caja: confirmar que el efectivo entró. El cliente nunca puede darse
  // por cobrado a sí mismo, que es la frontera entera de este endpoint.
  app.post("/api/orders/:id/settle", { preHandler: requireCaja, ...bodySchema({ note: S.note }) }, async (req) => {
    const id = Number(req.params.id);
    const order = await findOrderFor(id, req.user, true);
    if (order.cancelledAt) throw httpError(409, "El pedido está anulado.");

    const pendientes = order.charges.filter((c) => c.status === CHARGE_STATUS.PENDING);
    if (pendientes.length === 0) throw httpError(409, "El pedido no tiene cobros pendientes.");

    await prisma.$transaction((tx) => settlePending(tx, order, req.user.id));
    return orderToApi(await findOrderFor(id, req.user, true));
  });

  // Solo caja: liberar el depósito al recibir la prenda en buen estado.
  // Devolver la garantía, entera o reteniendo una parte por la tabla del §6.2
  // (`cases`, Caja) o por un porcentaje fuera de ella (`percent`, solo
  // Administración). Toda retención exige una observación: es lo que se le
  // enseña al cliente que reclama.
  app.post("/api/orders/:id/deposit-release", { preHandler: requireCaja, ...bodySchema({ note: S.note, cases: S.strs(20, 40), percent: S.num }) }, async (req) => {
    const id = Number(req.params.id);
    const order = await findOrderFor(id, req.user, true);
    if (order.cancelledAt) throw httpError(409, "El pedido está anulado.");
    const b = req.body ?? {};
    const note = typeof b.note === "string" && b.note.trim() ? b.note.trim().slice(0, 500) : null;

    const cases = Array.isArray(b.cases) ? b.cases : [];
    if (b.cases != null && !Array.isArray(b.cases)) throw httpError(400, "Los casos van como lista.");
    if (cases.length && b.percent != null) throw httpError(400, "O casos de la tabla, o un porcentaje: no los dos.");
    let percent = 0;
    if (cases.length) {
      try { percent = retentionPercent(cases); } catch (err) { throw httpError(400, err.message); }
    } else if (b.percent != null) {
      if (!hasCapability(req.user, CAPABILITY.ADMINISTRACION)) {
        throw httpError(403, "Un porcentaje fuera de la tabla es solo de Administración.");
      }
      if (!Number.isInteger(b.percent) || b.percent < 0 || b.percent > 100) throw httpError(400, "El porcentaje va de 0 a 100.");
      percent = b.percent;
    }
    if (percent > 0 && !note) throw httpError(400, "Explica qué le pasó a la prenda: es lo que verá el cliente.");
    if (percent > 0 && order.charges.some((c) => c.status === CHARGE_STATUS.PENDING)) {
      throw httpError(409, "Primero confirma el cobro: no se retiene una garantía que todavía no entró.");
    }

    const held = heldDepositCents(order.charges);
    if (held <= 0) throw httpError(409, "El pedido no tiene depósito retenido.");
    const retenido = retainedCents(held, percent);
    const motivos = cases.length ? cases.map((c) => RETENTION_CASES[c].label) : percent ? [`${percent} % fuera de la tabla`] : [];
    const lineas = percent
      ? retentionCharges(order.charges, { retainedCents: retenido, note: [motivos.join("; "), note].filter(Boolean).join(" · ") })
      : [depositReleaseCharge(order.charges, note ?? undefined)];

    const notice = await prisma.$transaction(async (tx) => {
      await tx.charge.createMany({ data: lineas.map((l) => ({ ...l, orderId: id })) });
      await logFinance(tx, {
        kind: FINANCE_EVENT.GARANTIA_LIBERADA,
        actorId: req.user.id,
        orderId: id,
        amountCents: held - retenido,
        note: retenido ? `Devueltos ${held - retenido} de ${held} centavos` : note ?? "Garantía liberada",
      });
      if (retenido) {
        await logFinance(tx, {
          kind: FINANCE_EVENT.RETENCION,
          actorId: req.user.id,
          orderId: id,
          amountCents: retenido,
          note: `${percent} % de la garantía: ${[motivos.join("; "), note].filter(Boolean).join(" · ")}`,
        });
      }
      return createNotice(tx, {
        userId: order.userId, kind: "GARANTIA", orderId: id,
        ...depositText(id, { heldCents: held, retainedCents: retenido, reasons: motivos, note }),
      });
    });
    await deliverNotice(notice, mailer, req.log);
    const pedido = orderToApi(await findOrderFor(id, req.user, true));
    return { ...pedido, deposit: { heldCents: held, retainedCents: retenido, refundedCents: held - retenido, percent } };
  });

  // Anular: revierte los cargos con líneas espejo y marca la fecha.
  app.post("/api/orders/:id/cancel", { ...RATE.write, preHandler: requireUser, ...bodySchema({ note: S.note, reason: S.str(20) }) }, async (req) => {
    const id = Number(req.params.id);
    // Anular un pedido ajeno es de Administración (§2.1), no de cualquier
    // capacidad: es la frontera de las decisiones que hay que poder explicar.
    // La excepción es «No vino»: el mostrador anula lo que nadie retiró, que
    // es un hecho que tiene delante y no mueve dinero ya entregado.
    const admin = hasCapability(req.user, CAPABILITY.ADMINISTRACION);
    const noShow = req.body?.reason === "NO_SHOW";
    const mostrador = noShow && hasCapability(req.user, CAPABILITY.MOSTRADOR);
    const order = await findOrderFor(id, req.user, admin || mostrador);
    if (order.cancelledAt) throw httpError(409, "El pedido ya estaba anulado.");
    if (noShow && (isDelivered(order) || order.start >= todayISO())) {
      throw httpError(409, "«No vino» es para un retiro que ya pasó sin entrega registrada.");
    }
    if (mostrador && !admin && order.userId === req.user.id) throw httpError(403, "No puedes anular así un pedido propio.");

    // Misma frontera que `canCancelOrder()` en el frontend: el cliente puede
    // anular mientras las prendas no estén en su poder, es decir, mientras el
    // local no haya registrado la entrega (aunque ya pasara el día de retiro:
    // si no vino, no alquiló). Después se resuelve hablando con el local, que
    // sí puede anular porque puede comprobarlo.
    if (!admin && isDelivered(order)) {
      throw httpError(409, "Ya recibiste las prendas: la anulación se gestiona con el local.");
    }

    const reversos = cancellationCharges(order.charges, req.body?.note);
    const anulado = await prisma.$transaction(async (tx) => {
      // Condición sobre `cancelledAt`: dos anulaciones simultáneas no pueden
      // escribir dos juegos de reversos.
      await lockUser(tx, order.userId);
      const { count } = await tx.order.updateMany({ where: { id, cancelledAt: null }, data: { cancelledAt: new Date() } });
      if (count === 0) throw httpError(409, "El pedido ya estaba anulado.");
      // Puntos fuera (si ya entraron) y cupón de vuelta a la cartera.
      await revokeOrderRewards(tx, order);
      if (reversos.length) {
        await tx.charge.createMany({ data: reversos.map((r) => ({ ...r, orderId: id })) });
      }
      await releaseForOrder(tx, id);
      await logFinance(tx, {
        kind: FINANCE_EVENT.ANULACION,
        actorId: req.user.id,
        orderId: id,
        amountCents: reversos.reduce((s, r) => s + r.amountCents, 0),
        note: [noShow ? `No vino a retirar (retiro del ${order.start})` : null,
          req.body?.note ? String(req.body.note).slice(0, 500) : null].filter(Boolean).join(" · ")
          || (order.userId === req.user.id ? "Anulado por el cliente" : "Anulado por el local"),
      });
      const notice = noShow
        ? await createNotice(tx, {
          userId: order.userId, kind: "ANULADO_SIN_RETIRO", orderId: id,
          ...noShowText(id, fmtDayEs(order.start), order.charges.some((c) => c.status === CHARGE_STATUS.SETTLED && c.amountCents > 0)),
        })
        : null;
      return { pedido: await tx.order.findUnique({ where: { id }, include: CON_LINEAS }), notice };
    });
    if (anulado.notice) await deliverNotice(anulado.notice, mailer, req.log);
    return orderToApi(anulado.pedido);
  });

  // Solo caja: la bitácora financiera de un pedido, de la más vieja a la más
  // nueva. Nunca la ve el cliente (§3.1).
  app.get("/api/orders/:id/finance-log", { preHandler: requireCaja }, async (req) => {
    const id = Number(req.params.id);
    await findOrderFor(id, req.user, true);
    return prisma.financeLog.findMany({
      where: { orderId: id },
      orderBy: { id: "asc" },
      include: { actor: { select: { name: true } } },
    });
  });
}
