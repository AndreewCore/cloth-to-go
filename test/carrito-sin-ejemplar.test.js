/**
 * Una prenda sin ejemplar libre en el servidor (la alquiló otra persona, está
 * en reparación o se dio de baja) no se puede añadir, y si ya estaba en el
 * carrito el carrito lo dice.
 *
 * Antes se podía añadir igual: `cartItemIds()` daba null, nunca se pedía la
 * cotización y el carrito y el pago se quedaban en "—" con el botón apagado,
 * sin decir por qué. El aviso que existía («Alguna prenda del carrito ya no
 * está disponible») solo salía al pulsar ese botón, que no se podía pulsar.
 */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");
const { CATALOG_FIXTURE_JS } = require("./helpers/catalog-fixture.js");
const { loadDom } = require("./helpers/load-dom.js");
const { installFakeApi, ITEM_BASE } = require("./helpers/fake-api.js");

const ROOT = path.join(__dirname, "..");

/** Deja al modelo `p` sin ningún ejemplar libre, como lo mandaría /api/products. */
function sinEjemplar(p) {
  p.items = [{ id: ITEM_BASE + p.id, available: false }];
}

/* ---------------- App ---------------- */

test("app: la tarjeta se apaga y no deja añadirla", () => {
  const { window: win, document: doc, app } = loadDom();
  const p = app.products[0];
  sinEjemplar(p);
  win.renderGrid();

  const card = [...doc.querySelectorAll("#grid .card")].find(c => c.textContent.includes(p.name));
  assert.ok(card.classList.contains("card-off"));
  assert.ok(card.querySelector(".add-btn").disabled);

  win.addToCart(p.id);
  assert.equal(app.cart.length, 0, "addToCart la rechaza aunque se llame directo");
});

test("app: el detalle no ofrece añadirla", () => {
  const { window: win, document: doc, app } = loadDom();
  const p = app.products[0];
  sinEjemplar(p);
  win.openDetail(p.id);

  assert.match(doc.querySelector(".detail-avail").textContent, /No disponible por el momento/);
  assert.equal(doc.querySelector('[data-action="addDetail"]'), null);
});

test("app: en el carrito se marca y el botón dice qué falta", () => {
  const { window: win, document: doc, app } = loadDom();
  const [libre, fuera] = app.products;
  app.cart = [{ id: libre.id }, { id: fuera.id }];
  sinEjemplar(fuera);
  app.view = "cart";
  win.renderSheet();

  const avisos = [...doc.querySelectorAll("#sheetBody .ci-unavailable")];
  assert.equal(avisos.length, 1, "solo la prenda sin ejemplar");
  assert.match(avisos[0].closest(".cart-item").textContent, new RegExp(fuera.name));
  const btn = doc.querySelector("#sheetFoot .pay-btn");
  assert.ok(btn.disabled);
  assert.match(btn.textContent, /Quita las prendas no disponibles/);
  assert.equal(doc.querySelector('[data-action="toCheckout"]'), null);
});

test("app: al quitarla el carrito vuelve a dejar continuar", () => {
  const { window: win, document: doc, app } = loadDom();
  const [libre, fuera] = app.products;
  app.cart = [{ id: libre.id }, { id: fuera.id }];
  sinEjemplar(fuera);
  app.view = "cart";
  win.removeItem(fuera.id);

  assert.ok(doc.querySelector('[data-action="toCheckout"]'));
});

/* ---------------- Web ---------------- */

/** Carga el sitio web (sin main.js) con la API falsa y una sesión iniciada. */
function cargarWeb() {
  const html = fs.readFileSync(path.join(ROOT, "web", "index.html"), "utf8");
  const dom = new JSDOM(html, { runScripts: "outside-only", url: "http://localhost/web/", pretendToBeVisual: true });
  const win = dom.window;
  installFakeApi(win);
  const archivos = ["js/icons.js", "js/data.js", "js/state.js", "js/api.js",
    "web/js/session.js", "web/js/catalog.js", "web/js/cart.js"];
  const src = archivos.map(f => fs.readFileSync(path.join(ROOT, f), "utf8") + (f === "js/data.js" ? CATALOG_FIXTURE_JS : "")).join("\n;\n");
  win.eval(`${src}
    ;function toast(m){ globalThis.__lastToast = m; }
    storeSessionToken("sesion-web");
    webUser = { sub: "test-user", name: "Ana Ruiz", email: "ana@test.com" };
    replaceCatalog(PRODUCTS.map(p => ({ ...p, items: [{ id: ${ITEM_BASE} + p.id, available: true }] })));
    globalThis.__WEB__ = {
      get products(){ return PRODUCTS; },
      get cart(){ return cart; },
      setCart(ids){ cart = ids.map(id => ({ id })); },
      setStep(s){ checkoutStep = s; },
    };`);
  return { win, doc: win.document, web: win.__WEB__ };
}

test("web: la tarjeta dice «No disponible por ahora» y no se añade", () => {
  const { win, doc, web } = cargarWeb();
  const p = web.products[0];
  sinEjemplar(p);
  win.renderGrid();

  const card = doc.querySelector(`.card[data-id="${p.id}"]`);
  assert.match(card.querySelector(".tag-out").textContent, /No disponible por ahora/);
  assert.equal(card.querySelector('[data-action="add"]'), null);

  win.addToCart(p.id);
  assert.equal(web.cart.length, 0);
  assert.match(win.__lastToast, /no está disponible/);
});

test("web: el carrito la marca, no deja seguir y el checkout lo explica", () => {
  const { win, doc, web } = cargarWeb();
  const [libre, fuera] = web.products;
  web.setCart([libre.id, fuera.id]);
  sinEjemplar(fuera);
  win.renderCart();

  assert.equal(doc.querySelectorAll("#cartBody .meta.unavailable").length, 1);
  const btn = doc.querySelector("#cartFoot .cta-btn");
  assert.ok(btn.disabled);
  assert.match(btn.textContent, /Quita las prendas no disponibles/);

  win.startCheckout();
  assert.ok(doc.getElementById("checkoutModal").hidden, "no abre el checkout");
  assert.match(win.__lastToast, /ya no está disponible/);

  // Si deja de estar libre con el checkout ya abierto, el pie lo dice.
  web.setStep("pago");
  win.renderCheckoutFoot();
  const pie = doc.getElementById("checkoutFoot");
  assert.match(pie.textContent, /Una prenda ya no está disponible/);
  assert.ok(pie.querySelector('[data-action="backToCart"]'));
  assert.equal(pie.querySelector('[data-action="placeOrder"]'), null);
});

test("web: la foto del avatar tapa la inicial en vez de ir debajo", () => {
  // Inicial y foto van dentro del mismo botón redondo; en la rejilla quedaban
  // una sobre otra y se veía la letra con media foto. jsdom no aplica el CSS
  // externo, así que se comprueba la regla.
  const css = fs.readFileSync(path.join(ROOT, "web", "css", "web.css"), "utf8");
  assert.match(/^\.avatar-btn\s*\{([^}]*)\}/m.exec(css)[1], /position:\s*relative/);
  assert.match(/^\.avatar-btn img\s*\{([^}]*)\}/m.exec(css)[1], /position:\s*absolute/);
});
