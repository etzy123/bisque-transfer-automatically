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

// ---------- Claude helper ----------
async function claude(prompt, maxTokens = 4000) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: maxTokens, messages: [{ role: "user", content: prompt }] }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Anthropic API fout ${r.status}: ${j.error?.message ?? JSON.stringify(j)}`);
  const out = j.content?.find((b) => b.type === "text")?.text ?? "";
  const m = out.match(/\[[\s\S]*\]/);
  if (!m) throw new Error("Kon antwoord van Claude niet lezen: " + (out.slice(0, 300) || JSON.stringify(j).slice(0, 300)));
  return JSON.parse(m[0]);
}

// ---------- Catalog cache (title, vendor, type of all active products) ----------
let catalog = { items: [], loaded: 0 };
const CATALOG_Q = `query($after:String){ products(first:250, after:$after, query:"status:active"){
  pageInfo{ hasNextPage endCursor } nodes{ id title vendor productType } } }`;
async function getCatalog() {
  if (catalog.items.length && Date.now() - catalog.loaded < 30 * 60 * 1000) return catalog.items;
  const items = [];
  let after = null;
  for (;;) {
    const d = await shopify(CATALOG_Q, { after });
    items.push(...d.products.nodes);
    if (!d.products.pageInfo.hasNextPage) break;
    after = d.products.pageInfo.endCursor;
  }
  catalog = { items, loaded: Date.now() };
  return items;
}

// ---------- Step 1: free text to structured specs ----------
const parseList = (text) => claude(
`Zet deze aanvullijst voor een golfwinkel (Bisque Golf, Amsterdam) om naar JSON. Antwoord met alleen een JSON array.
Per product of productgroep een object:
{"line": originele regel, "words": ["woorden of korte woordcombinaties waarvan er minstens een in de productnaam moet staan, Engels, met ruime synoniemen en schrijfwijzen (bijv. voor regenjassen: rain jacket, waterproof jacket, rain shell, rain)"], "brand": "merk dat in de productnaam of merknaam moet staan, of null", "colour": "specifieke kleur of null (null = alle kleuren)", "size": "specifieke maat of null (null = alle maten)", "maxPrice": getal of null, "optional": true bij voorwaardelijke of vage regels ("if we have", "if possible", "we need some more golf bags" zonder concreet product), "inShopify": false bij niet-verkoopproducten (stickers, tape, verpakkingsmateriaal), "what": "korte omschrijving van wat precies bedoeld wordt"}
Regels:
- "tees" zijn golftees (de pinnetjes), geen t-shirts. "divots" zijn pitchmarkeerders/divot tools. "shield divot" is een divot tool met schild-logo.
- Noemt een regel meerdere merken, kleuren-combinaties of productsoorten, maak dan meerdere objecten (bijv. Eastside en Manors polos apart, ballmarkers per kleurcombinatie mag in een object met colour null).
- Voor "Bisque" producten is brand "Bisque".

Lijst:
${text}`);

// ---------- Step 2: find products ----------
const wordRe = (w) => {
  const toks = w.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (!toks.length) return /$^/;
  toks[toks.length - 1] = toks[toks.length - 1].replace(/s$/, "") || toks[toks.length - 1];
  return new RegExp(`(^|[^a-z0-9])${toks.join("[^a-z0-9]*")}s?([^a-z0-9]|$)`, "i");
};
const hit = (re, t) => re.test(t) || re.test(t.replace(/-/g, ""));

async function candidates(spec) {
  const cat = await getCatalog();
  const res = (spec.words || []).map(wordRe);
  const brand = spec.brand?.toLowerCase();
  const byWord = cat.filter((p) => res.some((re) => hit(re, p.title) || hit(re, p.productType || "")));
  let c = brand ? byWord.filter((p) => p.title.toLowerCase().includes(brand) || (p.vendor || "").toLowerCase().includes(brand)) : byWord;
  if (!c.length) c = byWord; // brand filter too strict, fall back
  return c.slice(0, 80);
}

async function pickProducts(spec, cands) {
  if (!cands.length) return [];
  const list = cands.map((p, i) => `${i} | ${p.title} | ${p.vendor} | ${p.productType}`).join("\n");
  const idx = await claude(
`Een winkelmedewerker vroeg: "${spec.line}" (bedoeld: ${spec.what || spec.line}${spec.brand ? `, merk: ${spec.brand}` : ""}).
Welke van deze producten uit onze webshop zijn precies wat gevraagd is? Wees streng: tees zijn golftees (geen t-shirts), een handdoek is geen kledingstuk, een merkregel moet bij dat merk horen. Staan alle kleuren in aparte producten, neem dan alle kleuren mee tenzij een kleur gevraagd is.
Antwoord met alleen een JSON array van nummers, [] als niets past.

${list}`, 1000);
  return idx.map((i) => cands[i]).filter(Boolean);
}

const VARIANTS = `query($ids:[ID!]!){ nodes(ids:$ids){ ... on Product { id title vendor
  variants(first:100){ nodes{ id title sku price selectedOptions{name value}
    inventoryItem{ id tracked inventoryLevels(first:10){ nodes{ location{ id } quantities(names:["available"]){ quantity } } } } } } } } }`;

const avail = (variant, locId) =>
  variant.inventoryItem.inventoryLevels.nodes.find((l) => l.location.id === locId)?.quantities?.[0]?.quantity ?? 0;

async function findRows(spec, products) {
  if (!products.length) return [];
  const d = await shopify(VARIANTS, { ids: products.map((p) => p.id) });
  const rows = [];
  for (const p of d.nodes.filter(Boolean)) {
    for (const v of p.variants.nodes) {
      const opts = v.selectedOptions.map((o) => o.value.toLowerCase());
      if (spec.colour && !(p.title.toLowerCase().includes(spec.colour.toLowerCase()) || opts.some((o) => o.includes(spec.colour.toLowerCase())))) continue;
      if (spec.size && !opts.some((o) => o === spec.size.toLowerCase())) continue;
      if (spec.maxPrice && Number(v.price) > spec.maxPrice) continue;
      rows.push({
        product: p.title, variant: v.title === "Default Title" ? "" : v.title, sku: v.sku,
        inventoryItemId: v.inventoryItem.id, tracked: v.inventoryItem.tracked,
        origin: avail(v, ORIGIN_LOCATION_ID), dest: avail(v, DEST_LOCATION_ID),
      });
    }
  }
  return rows;
}

app.get("/", (req, res) => res.send(page(`<h2>Winkelaanvulling: Amstelveen naar Store Amsterdam</h2>
<form method="post" action="/propose">
<p>Plak de lijst van het personeel:</p><textarea name="list" required></textarea>
<p>Standaard aantal: <input type="number" name="pct" value="50" min="1" max="100"> % van de voorraad in Amstelveen (naar boven afgerond)</p>
<button>Maak voorstel</button></form>
<p style="margin-top:32px"><a href="/import">Of importeer een kant-en-klare lijst met producten en aantallen</a></p>`)));

// Step 2b: show proposal for approval
app.post("/propose", async (req, res) => {
  try {
    const pct = Math.min(100, Math.max(1, parseInt(req.body.pct) || 50));
    const specs = await parseList(req.body.list);
    const results = await Promise.all(specs.map(async (s) => {
      if (s.inShopify === false) return { s, skip: true };
      const cands = await candidates(s);
      const picked = await pickProducts(s, cands);
      const rows = await findRows(s, picked);
      return { s, rows, nCands: cands.length, nProducts: picked.length };
    }));
    let html = `<h2>Voorstel</h2><p class="muted">Aanvullen met ${pct}% van de voorraad in Amstelveen. Aantallen zijn aan te passen.</p><form method="post" action="/create">`;
    let n = 0;
    const seen = new Set();
    for (const { s, rows: allRows, skip, nCands, nProducts } of results) {
      const rows = skip ? [] : allRows.filter((r) => { if (seen.has(r.inventoryItemId)) return false; seen.add(r.inventoryItemId); return true; });
      html += `<h3>${esc(s.line)}</h3>`;
      if (skip) { html += `<div class="warn">Geen Shopify-product, niet via een transfer. Apart regelen.</div>`; continue; }
      if (!rows.length && allRows.length) { html += `<div class="warn">Alle varianten van deze regel staan al bij een eerdere regel.</div>`; continue; }
      if (!rows.length) { html += `<div class="warn">Geen match gevonden (${nCands} kandidaten bekeken, gezocht naar: ${esc((s.words || []).join(", "))}${s.brand ? ", merk " + esc(s.brand) : ""}). Controleer handmatig.</div>`; continue; }
      if (s.optional) html += `<div class="warn">Voorwaardelijk. Controleer of je dit wilt.</div>`;
      html += `<p class="muted">${nProducts} producten, ${rows.length} varianten</p><table><tr><th></th><th>Product</th><th>Variant</th><th>Amstelveen</th><th>Winkel</th><th>Aantal</th></tr>`;
      for (const r of rows) {
        const stock = r.origin > 0 && r.tracked;
        const q = Math.max(1, Math.ceil((r.origin * pct) / 100));
        html += `<tr><td><input type="checkbox" name="sel" value="${n}" ${stock && !s.optional ? "checked" : ""} ${stock ? "" : "disabled"}></td>
<td>${esc(r.product)}</td><td>${esc(r.variant)}</td><td>${r.origin}</td><td>${r.dest}</td><td>`;
        if (stock) html += `<input type="number" name="qty_${n}" value="${q}" min="1" max="${r.origin}">
<input type="hidden" name="item_${n}" value="${esc(r.inventoryItemId)}">`;
        else html += `<span class="muted">${r.tracked ? "geen voorraad" : "voorraad niet bijgehouden"}</span>`;
        html += `</td></tr>`;
        n++;
      }
      html += `</table>`;
    }
    html += `<button>Maak transfer aan (concept)</button></form>`;
    res.send(page(html));
  } catch (e) { res.status(500).send(page(`<h2>Fout</h2><pre>${esc(e.message)}</pre><a href="/">Terug</a>`)); }
});


// ---------- Import: lines "Product | Variant | Aantal | Voorraad Amstelveen (optioneel, voor dubbele namen)" ----------
const norm = (x) => String(x ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

app.get("/import", (req, res) => res.send(page(`<h2>Importeer lijst met aantallen</h2>
<p class="muted">Eén regel per variant: Product | Variant | Aantal | Voorraad Amstelveen (optioneel). Laat de variant leeg bij producten zonder varianten.</p>
<form method="post" action="/import"><textarea name="lines" required></textarea><br><button>Toon voorstel</button></form>
<p><a href="/">Terug</a></p>`)));

app.post("/import", async (req, res) => {
  try {
    const lines = String(req.body.lines).split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
      .map((l) => { const [title, variant = "", qty = "1", stock = ""] = l.split("|").map((x) => x.trim()); return { raw: l, title, variant, qty: parseInt(qty) || 1, stock: stock === "" ? null : parseInt(stock) }; });
    const cat = await getCatalog();
    const byTitle = new Map();
    for (const p of cat) { const k = norm(p.title); (byTitle.get(k) ?? byTitle.set(k, []).get(k)).push(p); }
    const ids = [...new Set(lines.flatMap((l) => (byTitle.get(norm(l.title)) ?? []).map((p) => p.id)))];
    const prods = new Map();
    for (let i = 0; i < ids.length; i += 40) {
      const d = await shopify(VARIANTS, { ids: ids.slice(i, i + 40) });
      for (const p of d.nodes.filter(Boolean)) prods.set(p.id, p);
    }
    const seen = new Set();
    const ok = [], bad = [];
    for (const l of lines) {
      const options = [];
      for (const cp of byTitle.get(norm(l.title)) ?? []) {
        const p = prods.get(cp.id);
        for (const v of p?.variants.nodes ?? []) {
          const vOk = l.variant ? norm(v.title) === norm(l.variant) : (v.title === "Default Title" || p.variants.nodes.length === 1);
          if (vOk) options.push({ p, v, origin: avail(v, ORIGIN_LOCATION_ID) });
        }
      }
      if (!options.length) { bad.push(`${l.raw}: product of variant niet gevonden`); continue; }
      const pick = options.find((o) => l.stock !== null && o.origin === l.stock) ?? options[0];
      if (seen.has(pick.v.inventoryItem.id)) continue;
      seen.add(pick.v.inventoryItem.id);
      ok.push({ l, ...pick, tracked: pick.v.inventoryItem.tracked, dest: avail(pick.v, DEST_LOCATION_ID), ambiguous: options.length > 1 });
    }
    let html = `<h2>Voorstel uit import</h2><p class="muted">${ok.length} regels gevonden. Controleer aantallen en vink af wat niet mee moet.</p>`;
    if (bad.length) html += `<div class="warn"><b>Niet gevonden:</b><br>${bad.map(esc).join("<br>")}</div>`;
    html += `<form method="post" action="/create"><table><tr><th></th><th>Product</th><th>Variant</th><th>Amstelveen</th><th>Winkel</th><th>Aantal</th></tr>`;
    ok.forEach((r, n) => {
      const stock = r.origin > 0 && r.tracked;
      const q = Math.max(1, Math.min(r.l.qty, r.origin));
      html += `<tr><td><input type="checkbox" name="sel" value="${n}" ${stock ? "checked" : "disabled"}></td><td>${esc(r.p.title)}</td><td>${esc(r.v.title === "Default Title" ? "" : r.v.title)}</td><td>${r.origin}</td><td>${r.dest}</td><td>`;
      html += stock ? `<input type="number" name="qty_${n}" value="${q}" min="1" max="${r.origin}"><input type="hidden" name="item_${n}" value="${esc(r.v.inventoryItem.id)}">${q < r.l.qty ? ' <span class="muted">verlaagd</span>' : ""}`
        : `<span class="muted">${r.tracked ? "geen voorraad" : "voorraad niet bijgehouden"}</span>`;
      html += `</td></tr>`;
    });
    html += `</table><button>Maak transfer aan (concept)</button></form>`;
    res.send(page(html));
  } catch (e) { res.status(500).send(page(`<h2>Fout</h2><pre>${esc(e.message)}</pre><a href="/import">Terug</a>`)); }
});

// Step 3: create the draft transfer
const CREATE = `mutation($input:InventoryTransferCreateInput!){
  inventoryTransferCreate(input:$input) @@IDEMP@@ { inventoryTransfer{ id name status } userErrors{ field message } } }`;

app.post("/create", async (req, res) => {
  try {
    const sel = [].concat(req.body.sel || []);
    const byItem = new Map();
    for (const i of sel) {
      const id = req.body[`item_${i}`], quantity = parseInt(req.body[`qty_${i}`]);
      if (id && quantity > 0 && !byItem.has(id)) byItem.set(id, { inventoryItemId: id, quantity });
    }
    const lineItems = [...byItem.values()];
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
  } catch (e) { res.status(500).send(page(`<h2>Fout</h2><pre>${esc(e.message)}</pre><a href="javascript:history.back()">Terug naar het voorstel (selectie blijft staan)</a>`)); }
});

app.listen(PORT, () => console.log(`Listening on ${PORT}`));
