/*
 * CSP de la app y de la web (etapa 4·5).
 *
 * La CSP de la web no admite scripts en línea, así que un `onerror="…"` en
 * una plantilla dejaría de funcionar en silencio en el navegador real (jsdom
 * no aplica CSP). Estas pruebas vigilan las dos mitades del trato: que no
 * vuelva ningún atributo on*= a las plantillas, y que el reemplazo
 * (`data-fallback` + `handleImageFallback`) haga lo mismo que hacían.
 */
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const { loadDom } = require("./helpers/load-dom");

const ROOT = path.join(__dirname, "..");
const leer = (f) => fs.readFileSync(path.join(ROOT, f), "utf8");
const fuentes = ["js", "web/js"].flatMap((d) =>
  fs.readdirSync(path.join(ROOT, d)).filter((f) => f.endsWith(".js")).map((f) => `${d}/${f}`));

/** Directivas de la CSP de un HTML, como `{ "script-src": "…" }`. */
function csp(html) {
  const m = leer(html).match(/http-equiv="Content-Security-Policy" content="([^"]+)"/);
  assert.ok(m, `${html} no declara CSP`);
  return Object.fromEntries(m[1].split(";").map((d) => d.trim()).filter(Boolean)
    .map((d) => { const [k, ...v] = d.split(/\s+/); return [k, v.join(" ")]; }));
}

test("ninguna plantilla lleva manejadores on*=\"…\" en el HTML que genera", () => {
  for (const f of fuentes) {
    // `img.onerror = fn` (propiedad) es código, no HTML: no lo frena la CSP.
    assert.doesNotMatch(leer(f), /\son[a-z]+\s*=\s*["']/, `${f} trae un manejador en línea`);
  }
  for (const html of ["index.html", "web/index.html"]) {
    assert.doesNotMatch(leer(html), /<script>|\son[a-z]+\s*=\s*["']/, `${html} trae script en línea`);
  }
});

test("la web no admite scripts en línea ni eval, y cierra plugins y <base>", () => {
  const d = csp("web/index.html");
  assert.doesNotMatch(d["script-src"], /unsafe-inline|unsafe-eval/);
  assert.equal(d["object-src"], "'none'");
  assert.equal(d["base-uri"], "'none'");
  assert.match(d["connect-src"], /cloth-to-go-api\.onrender\.com/, "la API desplegada");
  assert.match(d["script-src"], /accounts\.google\.com\/gsi\/client/, "el botón de Google");
});

test("la app también declara CSP, con lo que Maps exige y nada de plugins", () => {
  const d = csp("index.html");
  assert.equal(d["object-src"], "'none'");
  assert.equal(d["base-uri"], "'none'");
  assert.match(d["connect-src"], /cloth-to-go-api\.onrender\.com/);
  assert.match(d["script-src"], /googleapis\.com/, "el SDK de Maps");
});

test("una imagen rota con data-fallback se oculta o se quita, como hacía el onerror", () => {
  const { document, window } = loadDom();
  const box = document.createElement("div");
  box.innerHTML = '<img data-fallback="hide"><img data-fallback="remove"><img>';
  document.body.appendChild(box);
  const [oculta, quitada, sinNada] = box.querySelectorAll("img");
  for (const img of [oculta, quitada, sinNada]) img.dispatchEvent(new window.Event("error"));
  assert.equal(oculta.style.display, "none");
  assert.equal(quitada.isConnected, false);
  assert.equal(sinNada.style.display, "", "sin data-fallback no se toca");
});
