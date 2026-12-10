/**
 * Arrastrar con el mouse desplaza el contenido del marco del teléfono.
 *
 * En escritorio las barras de desplazamiento están ocultas y un revisor que
 * hizo clic y arrastró —el gesto de un celular— solo consiguió seleccionar
 * texto. jsdom no calcula layout ni carga las hojas de estilo, así que aquí se
 * le da a `main` a mano su `overflow-y: auto` (el de components.css) y un
 * tamaño de contenido y de caja para que cuente como desplazable.
 */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { loadDom } = require("./helpers/load-dom.js");

/** Monta la app con main.js y deja `main` con 1000 px de contenido en 400. */
function montar() {
  const env = loadDom({ withMain: true });
  const main = env.document.querySelector("main");
  main.style.overflowY = "auto";
  Object.defineProperty(main, "scrollHeight", { configurable: true, value: 1000 });
  Object.defineProperty(main, "clientHeight", { configurable: true, value: 400 });
  return { ...env, main };
}

/** Dispara un evento de puntero de mouse con coordenadas. */
function puntero(window, target, type, x, y) {
  target.dispatchEvent(new window.PointerEvent(type, {
    bubbles: true, cancelable: true, pointerType: "mouse", button: 0, clientX: x, clientY: y
  }));
}

test("arrastrar hacia arriba con el mouse baja el catálogo y anula el clic al soltar", () => {
  const { window, document, main } = montar();
  const grid = document.getElementById("grid");
  let clics = 0;
  grid.addEventListener("click", () => clics++);

  puntero(window, grid, "pointerdown", 100, 300);
  puntero(window, document, "pointermove", 100, 180);
  assert.equal(main.scrollTop, 120);
  assert.ok(document.querySelector(".phone").classList.contains("drag-scrolling"));

  puntero(window, document, "pointerup", 100, 180);
  grid.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  assert.equal(clics, 0, "el clic que sigue al arrastre no debe llegar a la tarjeta");
  assert.ok(!document.querySelector(".phone").classList.contains("drag-scrolling"));
});

test("un clic con temblor por debajo del umbral sigue siendo un clic", () => {
  const { window, document, main } = montar();
  const grid = document.getElementById("grid");
  let clics = 0;
  grid.addEventListener("click", () => clics++);

  puntero(window, grid, "pointerdown", 100, 300);
  puntero(window, document, "pointermove", 102, 298);
  puntero(window, document, "pointerup", 102, 298);
  grid.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
  assert.equal(main.scrollTop, 0);
  assert.equal(clics, 1);
});

test("el tacto y los campos de texto no pasan por el arrastre", () => {
  const { window, document, main } = montar();
  const grid = document.getElementById("grid");

  grid.dispatchEvent(new window.PointerEvent("pointerdown", {
    bubbles: true, pointerType: "touch", clientX: 100, clientY: 300
  }));
  puntero(window, document, "pointermove", 100, 100);
  assert.equal(main.scrollTop, 0, "el tacto usa el desplazamiento nativo");
  puntero(window, document, "pointerup", 100, 100);

  const campo = document.createElement("input");
  grid.appendChild(campo);
  puntero(window, campo, "pointerdown", 100, 300);
  puntero(window, document, "pointermove", 100, 100);
  assert.equal(main.scrollTop, 0, "arrastrar en un campo selecciona su texto");
});
