import express from "express";
import crypto from "node:crypto";

const {
  SHOPIFY_SHOP = "bisquegolfdev.myshopify.com",
  SHOPIFY_CLIENT_ID,
  SHOPIFY_CLIENT_SECRET,
  ANTHROPIC_API_KEY,
  APP_PASSWORD,
  ORIGIN_LOCATION_ID = "gid://shopify/Location/67290235072", // Amstelveen
  DEST_LOCATION_ID = "gid://shopify/Location/66370601152", // Store Amsterdam
  PORT = 3000,
} = process.env;
const API = "2026-04";

for (const k of ["SHOPIFY_CLIENT_ID", "SHOPIFY_CLIENT_SECRET", "ANTHROPIC_API_KEY", "APP_PASSWORD"]) {
  if (!process.env[k]) console.warn(`Missing env var ${k}`);
}

const app = express();
app.use(express.urlencoded({ extended: true, limit: "1mb" }));

// Simple password protection (any username)
app.use((req, res, next) => {
  const pw = Buffer.from((req.headers.authorization || "").replace("Basic ", ""), "base64")
    .toString().split(":").slice(1).join(":");
  if (APP_PASSWORD && pw === APP_PASSWORD) return next();
  res.set("WWW-Authenticate", 'Basic realm="Bisque transfers"').status(401).send("Login vereist");
});

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const page = (body) => `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Bisque winkelaanvulling</title>
<style>body{font:15px system-ui;max-width:1000px;margin:24px auto;padding:0 16px}table{border-collapse:collapse;width:100%}
td,th{border-bottom:1px solid #ddd;padding:6px 8px;text-align:left}h3{margin:24px 0 4px}textarea{width:100%;height:320px}
.warn{background:#fff4e5;padding:8px 12px;border-radius:6px;margin:8px 0}.muted{color:#777}input[type=number]{width:60px}
button{padding:10px 18px;font-size:15px;margin-top:12px}</style>${body}`;

// Dev Dashboard apps get a token via client credentials grant; it expires after 24h, so cache and refresh.
let tokenCache = { value: null, expires: 0 };
async function getToken() {
  if (tokenCache.value && Date.now() < tokenCache.expires - 5 * 60 * 1000) return tokenCache.value;
  const r = await fetch(`https://${SHOPIFY_SHOP}/admin/oauth/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: SHOPIFY_CLIENT_ID, client_secret: SHOPIFY_CLIENT_SECRET }),
  });
  if (!r.ok) throw new Error(`Token request failed: ${r.status} ${await r.text()}`);
  const j = await r.json();
  tokenCache = { value: j.access_token, expires: Date.now() + (j.expires_in ?? 86399) * 1000 };
  return tokenCache.value;
}

async function shopify(query, variables, key) {
  const q = key ? query.replace("@@IDEMP@@", `@idempotent(key: "${key}")`) : query;
  const r = await fetch(`https://${SHOPIFY_SHOP}/admin/api/${API}/graphql.json`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": await getToken() },
    body: JSON.stringify({ query: q, variables }),
  });
  const j = await r.json();
  if (j.errors) throw new Error(JSON.stringify(j.errors));
  return j.data;
}

// Step 1: turn the free text list into structured search specs
async function parseList(text) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: "claude-sonnet-5-5",
      max_tokens: 4000,
      messages: [{ role: "user", content:
`Zet deze aanvullijst voor een golfwinkel om naar JSON. Antwoord met alleen een JSON array, zonder uitleg.
Per regel (of per bullet) een object:
{"line": originele tekst, "search": "korte Shopify productzoekopdracht (merk + producttype, Engels)", "colour": "kleur of null (null = alle kleuren)", "size": "maat of null (null = alle maten)", "maxPrice": getal of null, "optional": true als de regel voorwaardelijk is ("if we have", "if possible"), "inShopify": false als het geen verkoopproduct is (stickers, tape, verpakkingsmateriaal)}
Als een regel meerdere producten noemt (bijv. meerdere ballmarker-kleuren of meerdere merken), maak dan meerdere objecten.

Lijst:
${text}` }],
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Anthropic API fout ${r.status}: ${j.error?.message ?? JSON.stringify(j)}`);
  const out = j.content?.find((b) => b.type === "text")?.text ?? "";
  const m = out.match(/\[[\s\S]*\]/);
  if (!m) throw new Error("Kon de lijst niet verwerken. Antwoord van Claude: " + (out.slice(0, 300) || JSON.stringify(j).slice(0, 300)));
  return JSON.parse(m[0]);
}

const SEARCH = `query($q:String!){ products(first:8, query:$q){ nodes{ id title vendor
  variants(first:100){ nodes{ id title sku price selectedOptions{name value}
    inventoryItem{ id inventoryLevels(first:10){ nodes{ location{ id } quantities(names:["available"]){ quantity } } } } } } } } }`;

const avail = (variant, locId) =>
  variant.inventoryItem.inventoryLevels.nodes.find((l) => l.location.id === locId)?.quantities?.[0]?.quantity ?? 0;

async function findRows(spec) {
  const d = await shopify(SEARCH, { q: spec.search });
  const rows = [];
  for (const p of d.products.nodes) {
    for (const v of p.variants.nodes) {
      const opts = v.selectedOptions.map((o) => o.value.toLowerCase());
      if (spec.colour && !opts.some((o) => o.includes(spec.colour.toLowerCase()))) continue;
      if (spec.size && !opts.some((o) => o === spec.size.toLowerCase())) continue;
      if (spec.maxPrice && Number(v.price) > spec.maxPrice) continue;
      rows.push({
        product: p.title, variant: v.title === "Default Title" ? "" : v.title, sku: v.sku,
        inventoryItemId: v.inventoryItem.id,
        origin: avail(v, ORIGIN_LOCATION_ID), dest: avail(v, DEST_LOCATION_ID),
      });
    }
  }
  return rows;
}

app.get("/", (req, res) => res.send(page(`<h2>Winkelaanvulling: Amstelveen naar Store Amsterdam</h2>
<form method="post" action="/propose">
<p>Plak de lijst van het personeel:</p><textarea name="list" required></textarea>
<p>Standaard aantal per variant: <input type="number" name="qty" value="2" min="1"></p>
<button>Maak voorstel</button></form>`)));

// Step 2: show proposal for approval
app.post("/propose", async (req, res) => {
  try {
    const qty = Math.max(1, parseInt(req.body.qty) || 1);
    const specs = await parseList(req.body.list);
    let html = `<h2>Voorstel</h2><form method="post" action="/create">`;
    let n = 0;
    for (const s of specs) {
      html += `<h3>${esc(s.line)}</h3>`;
      if (s.inShopify === false) { html += `<div class="warn">Geen Shopify-product, niet via een transfer. Apart regelen.</div>`; continue; }
      const rows = await findRows(s);
      if (!rows.length) { html += `<div class="warn">Geen match gevonden (zoekterm: ${esc(s.search)}). Controleer handmatig.</div>`; continue; }
      if (s.optional) html += `<div class="warn">Voorwaardelijk. Controleer of je dit wilt.</div>`;
      html += `<table><tr><th></th><th>Product</th><th>Variant</th><th>Amstelveen</th><th>Winkel</th><th>Aantal</th></tr>`;
      for (const r of rows) {
        const ok = r.origin > 0 && !s.optional;
        html += `<tr><td><input type="checkbox" name="sel" value="${n}" ${ok ? "checked" : ""} ${r.origin > 0 ? "" : "disabled"}></td>
<td>${esc(r.product)}</td><td>${esc(r.variant)}</td><td>${r.origin}</td><td>${r.dest}</td>
<td><input type="number" name="qty_${n}" value="${Math.min(qty, Math.max(r.origin, 1))}" min="1" max="${r.origin}">
<input type="hidden" name="item_${n}" value="${esc(r.inventoryItemId)}"><input type="hidden" name="label_${n}" value="${esc(r.product + " " + r.variant)}"></td></tr>`;
        n++;
      }
      html += `</table>`;
    }
    html += `<button>Maak transfer aan (concept)</button></form>`;
    res.send(page(html));
  } catch (e) { res.status(500).send(page(`<h2>Fout</h2><pre>${esc(e.message)}</pre><a href="/">Terug</a>`)); }
});

// Step 3: create the draft transfer
const CREATE = `mutation($input:InventoryTransferCreateInput!){
  inventoryTransferCreate(input:$input) @@IDEMP@@ { inventoryTransfer{ id name status } userErrors{ field message } } }`;

app.post("/create", async (req, res) => {
  try {
    const sel = [].concat(req.body.sel || []);
    const lineItems = sel.map((i) => ({ inventoryItemId: req.body[`item_${i}`], quantity: parseInt(req.body[`qty_${i}`]) }))
      .filter((l) => l.quantity > 0);
    if (!lineItems.length) return res.send(page(`<p>Niets geselecteerd.</p><a href="/">Terug</a>`));
    const input = { originLocationId: ORIGIN_LOCATION_ID, destinationLocationId: DEST_LOCATION_ID, lineItems,
      note: "Winkelaanvulling via transfer-tool", referenceName: `Aanvulling ${new Date().toISOString().slice(0, 10)}` };
    const key = crypto.createHash("sha256").update(JSON.stringify(input)).digest("hex").slice(0, 32);
    const d = await shopify(CREATE, { input }, key);
    const r = d.inventoryTransferCreate;
    if (r.userErrors.length) throw new Error(r.userErrors.map((e) => e.message).join("; "));
    const t = r.inventoryTransfer;
    const id = t.id.split("/").pop();
    res.send(page(`<h2>Transfer aangemaakt: ${esc(t.name)} (${esc(t.status)})</h2><p>${lineItems.length} regels.</p>
<p><a href="https://${esc(SHOPIFY_SHOP)}/admin/inventory_transfers/${id}">Open in Shopify</a></p><a href="/">Nieuwe lijst</a>`));
  } catch (e) { res.status(500).send(page(`<h2>Fout</h2><pre>${esc(e.message)}</pre><a href="/">Terug</a>`)); }
});

app.listen(PORT, () => console.log(`Listening on ${PORT}`));
