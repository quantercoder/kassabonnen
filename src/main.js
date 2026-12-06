// Kassabon-tool: alles draait in de browser. Niets wordt opgeslagen:
// geen localStorage, geen cookies, geen eigen server. Foto's gaan alleen
// naar api.anthropic.com om gelezen te worden (afgedwongen met de CSP in index.html).
import Anthropic from "@anthropic-ai/sdk";
import ExcelJS from "exceljs";
import JSZip from "jszip";

const $ = (s) => document.querySelector(s);
let rows = []; // { file, url, status, datum, winkel, totaal, valuta, opmerking }

const SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["datum", "winkel", "totaal", "valuta", "opmerking"],
  properties: {
    datum: { type: "string", description: "Aankoopdatum als JJJJMMDD, of lege string als onleesbaar" },
    winkel: { type: "string", description: "Korte winkelnaam, bv. 'Albert Heijn', 'H&M', 'Action'" },
    totaal: { type: ["number", "null"], description: "Totaal betaald bedrag; negatief bij retour; null als onbekend" },
    valuta: { type: "string", description: "ISO-valutacode, bv. EUR, PLN" },
    opmerking: { type: "string", description: "Korte Nederlandse opmerking bij bijzonderheden, anders leeg" },
  },
};

const PROMPT = `Dit is een foto van een kassabon (of pinbon/pakbon). Lees de aankoopdatum, de winkel en het totaalbedrag.
- datum: de aankoopdatum als JJJJMMDD (bv. 20240629). Die staat meestal bovenaan of onderaan, vaak naast de tijd of bij de pinbetaling (ook op een pinbon). Alleen als er echt geen datum op staat: lege string.
- winkel: korte, herkenbare naam zonder vestiging of rechtsvorm (dus "Albert Heijn", niet "Albert Heijn 1234 B.V.").
- totaal: het uiteindelijk betaalde totaal. Retour/geld terug: negatief. Onleesbaar: null.
- opmerking: alleen bij iets bijzonders, kort: "alleen pinbon", "retour", "betaling geweigerd", "pakbon, geen factuur", "datum deels onleesbaar", "buitenlandse valuta", enz.`;

const promptText = () => `${PROMPT}\n- De datum staat op deze bonnen in de volgorde ${ORDER_TEXT[dateOrder()]}. Zet hem om naar JJJJMMDD.`;

// Verkleint de foto (scheelt kosten en tijd) en geeft base64-JPEG terug.
async function toJpegB64(file, max = 1600) {
  const bmp = await createImageBitmap(file);
  const s = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * s);
  c.height = Math.round(bmp.height * s);
  c.getContext("2d").drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  return c.toDataURL("image/jpeg", 0.85).split(",")[1];
}

// ---------- engine 1: Claude API ----------
async function readClaude(client, file) {
  const data = await toJpegB64(file);
  const res = await client.beta.messages.create({
    model: "claude-opus-5-5",
    max_tokens: 4000,
    output_config: { effort: "medium", format: { type: "json_schema", schema: SCHEMA } },
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    messages: [{
      role: "user",
      content: [
        { type: "image", source: { type: "base64", media_type: "image/jpeg", data } },
        { type: "text", text: promptText() },
      ],
    }],
  });
  if (res.stop_reason === "refusal") throw new Error("geweigerd door model");
  if (res.stop_reason === "max_tokens") throw new Error("antwoord afgekapt");
  const text = res.content.find((b) => b.type === "text")?.text;
  if (!text) throw new Error("leeg antwoord");
  const r = JSON.parse(text);
  return { ...r, datum: normalizeDate(r.datum) };
}

// ---------- engine 2: Google Gemini (gratis tier) ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function readGemini(key, model, file) {
  const data = await toJpegB64(file);
  const body = JSON.stringify({
    contents: [{ parts: [
      { inline_data: { mime_type: "image/jpeg", data } },
      { text: promptText() + "\nAntwoord alleen met JSON volgens dit schema:\n" + JSON.stringify(SCHEMA) },
    ] }],
    generationConfig: { responseMimeType: "application/json" },
  });
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: "POST", headers: { "content-type": "application/json", "x-goog-api-key": key }, body,
    });
    if ((res.status === 429 || res.status >= 500) && attempt < 5) { await sleep(10000 * (attempt + 1)); continue; } // gratis tier: weinig verzoeken per minuut
    const json = await res.json();
    if (!res.ok) throw new Error(res.status === 400 || res.status === 403 ? "ongeldige key of model" : json.error?.message || res.status);
    const text = json.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("");
    if (!text) throw new Error("leeg antwoord");
    const r = JSON.parse(text);
    return { datum: normalizeDate(r.datum), winkel: r.winkel || "", totaal: typeof r.totaal === "number" ? r.totaal : null, valuta: r.valuta || "EUR", opmerking: r.opmerking || "" };
  }
}

// ---------- engine 3: lokaal (Tesseract OCR in de browser) ----------
let tess; // één worker, hergebruikt
async function getTess() {
  if (!tess) {
    const { createWorker } = await import("tesseract.js");
    const abs = (p) => new URL(p, location.href).href;
    tess = await createWorker("nld", 1, {
      workerPath: abs("tess/worker.min.js"), corePath: abs("tess/"), langPath: abs("tess/"),
      workerBlobURL: false, cacheMethod: "none", // niets in browseropslag
    });
  }
  return tess;
}

// Grijs + contrast oprekken + schalen: helpt OCR flink bij vale bonnen. Drie schalen, want elke
// schaal leest andere cijfers verkeerd; samen stemmen ze de fouten weg.
const SCALES = {
  std: (w, h) => Math.min(2, 2200 / Math.max(w, h)), // hele bon klein: goed voor de opbouw
  wide: (w, h) => Math.min(2.5, 1800 / w, 12000 / h), // breed: kleine bonprinter-cijfers groot
  nat: (w, h) => Math.min(1, 6000 / h), // origineel formaat
};
async function enhance(file, scale = "std") {
  const bmp = await createImageBitmap(file);
  const s = SCALES[scale](bmp.width, bmp.height);
  const c = document.createElement("canvas");
  c.width = Math.round(bmp.width * s);
  c.height = Math.round(bmp.height * s);
  const g = c.getContext("2d", { willReadFrequently: true });
  g.drawImage(bmp, 0, 0, c.width, c.height);
  bmp.close();
  const img = g.getImageData(0, 0, c.width, c.height), p = img.data;
  const hist = new Uint32Array(256), gray = new Uint8Array(p.length / 4);
  for (let i = 0; i < gray.length; i++) hist[(gray[i] = (p[i * 4] * 299 + p[i * 4 + 1] * 587 + p[i * 4 + 2] * 114) / 1000 | 0)]++;
  const pct = (q) => { let n = 0, t = gray.length * q; for (let v = 0; v < 256; v++) if ((n += hist[v]) >= t) return v; return 255; };
  // papier = lichtste 90%-grens, inkt = donkerste 0,2%; werkt ook als er weinig tekst op de foto staat
  const hi = pct(0.9), lo = Math.min(pct(0.002), hi - 10);
  for (let i = 0; i < gray.length; i++) {
    const v = Math.max(0, Math.min(255, ((gray[i] - lo) * 255) / (hi - lo)));
    p[i * 4] = p[i * 4 + 1] = p[i * 4 + 2] = v;
  }
  g.putImageData(img, 0, 0);
  return c;
}

const STORES = ["Albert Heijn", "Jumbo", "Lidl", "Aldi", "Vomar", "Dirk", "Plus", "Coop", "Spar", "Hoogvliet", "DekaMarkt", "Poiesz",
  "Action", "Kruidvat", "HEMA", "Etos", "Trekpleister", "H&M", "Primark", "Zeeman", "Wibra", "Blokker", "Xenos", "Karwei", "Gamma",
  "Praxis", "Hornbach", "IKEA", "Rituals", "Douglas", "MediaMarkt", "Coolblue", "Intertoys", "Bruna", "McDonalds", "Burger King",
  "KFC", "Starbucks", "Subway", "Holland & Barrett", "Big Bazar", "Flying Tiger", "Rossmann", "dm"];
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s*").replace(/&/, "\\s*&\\s*");
const STORE_RE = STORES.map((s) => [s, new RegExp(`(^|[^a-z0-9])${esc(s).replace("McDonalds", "mc\\s*donald'?s")}([^a-z]|$)`, "i")]);
// winkels waarvan de naam alleen als logo op de bon staat: herkennen aan vaste tekst
STORE_RE.push(["Vomar", /voordeel[^a-z]{0,12}markt|filiaal:?\s*van\s*d|606824/i], ["Action", /betaalmethode|betaalwijze\s*\(n\)/i],
  ["Parkeren VUmc", /[rl]kee?rb\w{0,7}\s*(vu|w)|vu-?vumc/i],
  ["Chun", /chun\s*caf/i], ["de Bijenkorf", /bijen\s*korf/i], ["Fieten Olie", /fieten/i], ["Bapsang", /bapsang/i]);
// de winkel die het hoogst op de bon staat; een keten-naam verderop is meestal een artikel of OCR-ruis
// ("Chun Café de Bijenkorf" = Chun, "2,50 lidl" op een Vomar-bon telt niet)
const findStore = (text) => {
  let best = null;
  for (const [name, re] of STORE_RE) { const i = text.search(re); if (i >= 0 && (!best || i < best[1])) best = [name, i]; }
  return best?.[0];
};

// ---------- datum ----------
// Volgorde van dag en maand op de bon: "mdy" (maand.dag.jaar) of "dmy" (dag-maand-jaar).
const dateOrder = () => document.querySelector("#order")?.value || "dmy";
const ORDER_TEXT = { mdy: "maand.dag.jaar (bv. 06.29.2024 = 29 juni 2024)", dmy: "dag-maand-jaar (bv. 29-06-2024 = 29 juni 2024)" };
const MONTHS = { jan: 1, feb: 2, mrt: 3, maa: 3, mar: 3, apr: 4, mei: 5, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, okt: 10, oct: 10, nov: 11, dec: 12 };
const ymd = (y, mo, d) => {
  if (y < 100) y += 2000;
  const t = new Date(Date.UTC(y, mo - 1, d));
  if (y < 1900 || y > new Date().getFullYear() + 1 || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) return null;
  return `${y}${String(mo).padStart(2, "0")}${String(d).padStart(2, "0")}`;
};

// Zoekt een datum in (OCR-)tekst. Kan tegen typische OCR-fouten: O/o voor 0, I/l/| voor 1, spaties of komma's als scheiding.
export function findDate(text, order = dateOrder()) {
  const t = text.replace(/(?<=\d)[Oo]|[Oo](?=\d)/g, "0").replace(/(?<=\d)[Il|]|[Il|](?=\d)/g, "1");
  const pats = [ // scheidingsteken: - . / of , met eventueel spaties eromheen
    [/(?<!\d)(20\d\d)\s*[-./,]\s*(\d{1,2})\s*[-./,]\s*(\d{1,2})(?!\d)/g, (m) => ymd(+m[1], +m[2], +m[3])],
    [/(?<!\d)(\d{1,2})\s*[-./,]\s*(\d{1,2})\s*[-./,]\s*(\d{4}|\d{2})(?!\d)/g, (m) => {
      let [a, b] = [+m[1], +m[2]];
      if (order === "mdy" ? a > 12 && b <= 12 : b > 12 && a <= 12) [a, b] = [b, a]; // ondubbelzinnig: volgorde volgt uit de getallen
      return order === "mdy" ? ymd(+m[3], a, b) : ymd(+m[3], b, a);
    }],
    [/(?<!\d)(\d{1,2})\s*[-. ]?\s*(jan|feb|mrt|maa|mar|apr|mei|may|jun|jul|aug|sep|okt|oct|nov|dec)[a-z]*\.?\s*[-. ]?\s*(\d{4}|\d{2})(?!\d)/gi, (m) => ymd(+m[3], MONTHS[m[2].toLowerCase()], +m[1])],
    [/(?<!\d)(20\d\d)(\d\d)(\d\d)(?!\d)/g, (m) => ymd(+m[1], +m[2], +m[3])],
  ];
  // OCR leest een 0 met punt of streep (bonprinters) vaak als 9: probeer bij een onmogelijke datum
  // 9 -> 0, met zo min mogelijk wijzigingen.
  const fix90 = (m, fn) => {
    const g = [m[1], m[2], m[3]], pos = [];
    g.forEach((s, gi) => [...s].forEach((c, ci) => c === "9" && pos.push([gi, ci])));
    if (!pos.length || pos.length > 6 || !/^\d+$/.test(g.join(""))) return null;
    let best = null;
    for (let mask = 1; mask < 1 << pos.length; mask++) {
      const gs = g.map((s) => [...s]);
      pos.forEach(([gi, ci], k) => { if ((mask >> k) & 1) gs[gi][ci] = "0"; });
      const v = fn([m[0], ...gs.map((x) => x.join(""))]);
      const n = mask.toString(2).replace(/0/g, "").length;
      if (v && (!best || n < best.n)) best = { v, n };
    }
    return best?.v || null;
  };
  // Elke gevonden datum stemt; staat dezelfde datum vaker op de bon (kop én pinbetaling) of in meerdere
  // leesrondes, dan wint hij van een eenmalig verkeerd gelezen cijfer (18/08 als 18/06).
  const votes = new Map();
  for (const line of t.split("\n")) {
    for (const [re, fn] of pats) for (const m of line.matchAll(re)) {
      let v = fn(m), fixed = false;
      if (!v) { v = fix90(m, fn); fixed = true; }
      if (!v) continue;
      // voorkeur: regel met "datum"/"date" of een tijd erbij
      const score = (/dat(um|e)|tijd|time/i.test(line) ? 2 : 0) + (/\d{1,2}[:.]\d{2}(?![.,]?\d)/.test(line.replace(m[0], "")) ? 1 : 0) - (fixed ? 0.5 : 0);
      const sc = score - (v < "2000" ? 1 : 0); // oude jaartallen mogen, maar een recente datum gaat voor
      const o = votes.get(v) || { sum: 0, top: -9 };
      votes.set(v, { sum: o.sum + sc + 2, top: Math.max(o.top, sc) });
    }
  }
  return [...votes].sort((a, b) => b[1].sum - a[1].sum || b[1].top - a[1].top)[0]?.[0] || "";
}
const normalizeDate = (s) => (typeof s === "string" ? findDate(s) : "");

export function parseReceiptText(text, logo = "") {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  // winkel: bekende keten, anders de eerste regel met echte letters die geen adres/telefoon (cijfers)
  // of soort bon is; van een website blijft de naam over (www.bapsang.nl -> bapsang)
  let winkel = findStore(text);
  if (!winkel && /\bAH\b/.test(text)) winkel = "Albert Heijn";
  if (!winkel) winkel = logo;
  if (!winkel) winkel = (lines.find((l) => /[a-z]{3,}/i.test(l) && !/\d|^\W*k?[wu]i?ta?nt|kassabon|klantenbon/i.test(l)) || "")
    .replace(/^.*www\.|\.[a-z]{2,3}\W*$/gi, "").replace(/[^\p{L}\p{N}&' -]/gu, "").trim()
    .replace(/^\p{Ll}{1,2}\s+(?=\p{Lu})|(\s+\S)+$/gu, "").slice(0, 30); // OCR-ruis: "xk Noodle Works", "Bijenkorf É"
  const datum = findDate(text);
  // bedrag: laatste bedrag op de regel. 1.234,56 mag; één losse cijfer na de centen aan het eind van
  // de regel is een verkeerd gelezen €-teken ("7,608" = 7,60€).
  const amounts = (l) => [...l.matchAll(/(-)?\s*(\d{1,3}(?:\.\d{3})+|\d{1,5})[.,](\d{2})(?:\d(?=\s*$))?(?!\d)/g)]
    .map((m) => Number(`${m[1] || ""}${m[2].replace(/\./g, "")}.${m[3]}`));
  const amount = (l, first = false) => amounts(l).at(first ? 0 : -1) ?? null;
  // totaal: stemmen. Elke regel die naar het eindbedrag wijst geeft zijn bedrag punten; het bedrag met
  // de meeste punten wint. Subtotaal, BTW-regels en "Totaal net" zijn geen eindbedrag. OCR verminkt vaak
  // één van de regels (op Vomar-bonnen meestal de grote "Totaal"), de andere wijzen dan toch hetzelfde aan.
  const votes = new Map();
  const vote = (v, w) => v && votes.set(v, (votes.get(v) || 0) + w);
  const subs = [], deals = [], sums = new Set();
  const cents = (x) => Math.round(x * 100);
  lines.forEach((l, i) => {
    // twee bedragen naast elkaar die samen een kandidaat vormen: netto + btw op de btw-regels
    const a = amounts(l);
    for (let k = 0; k + 1 < a.length; k++) sums.add(cents(a[k] + a[k + 1]));
    if (/vo+rde+l?\W*\d|vo+rde+l?\W*$/i.test(l) && !/zak/i.test(l)) deals.push(amount(l)); // "Jouw voordeel 4,75"
    if (/visa|debit|maestro/i.test(l)) l = l.replace(/(\d):(\d\d)\s*$/, "$1,$2"); // "Visa Debit 20:54"
    const v = amount(l);
    if (/sub\s*tota/i.test(l)) { subs.push(v); return vote(v, 1); }
    // kop "TOTAAL INCL.BTW  TOTAAL BEDRAG  BTW-TOTAAL": het eerste bedrag eronder is het totaal
    if (/tota.*(incl|bedrag)/i.test(l) && v === null) return vote(amount(lines[i + 1] || "", true), 3);
    if (/btw|incl|excl|\bnet|voordeel|korting|\d\s*x\s/i.test(l)) return;
    if (/te\s*betalen|tota|otaa|summe|amount\s*due/i.test(l)) return v === null && /:\s*$/.test(l) ? vote(amount(lines[i + 1] || ""), 3) : vote(v, 3);
    if (/visa|debit|maestro|master|v\s*pay|\bpin\b|contant|cash|betaal|gegeven/i.test(l)) return vote(v, 3);
    if (/[:;]\s*-?[\d.,]+\s*eu\w?\W*$/i.test(l)) return vote(v, 3); // "Totaal: 21,77 EUR" met verminkt woord
    if (/eur\s*$|€/i.test(l)) vote(v, 1);
  });
  // rekencontrole: OCR haalt op bonprinters vaak cijfers door elkaar (3/9, 8/0, 7/1). Een kandidaat die
  // ook uit een som volgt (netto + btw, subtotaal - voordeel) is vrijwel zeker goed gelezen.
  for (const s of subs) for (const d of deals) if (s !== null && d !== null) { const t = cents(s - Math.abs(d)) / 100; sums.add(cents(t)); vote(t, 2); }
  for (const [v, w] of votes) if (sums.has(cents(v))) votes.set(v, w + 4);
  let totaal = votes.size ? [...votes].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0][0] : null;
  if (totaal === null) {
    const all = lines.map(amount).filter((v) => v !== null);
    if (all.length) totaal = Math.max(...all);
  }
  if (totaal > 0 && /terugbetaling/i.test(text)) totaal = -totaal; // retourbon: geld terug
  const mist = [!datum && "datum", totaal === null && "bedrag"].filter(Boolean);
  return { datum, winkel, totaal, valuta: /PLN|zł/i.test(text) ? "PLN" : "EUR", opmerking: "lokaal gelezen, controleer" + (mist.length ? `; ${mist.join(" en ")} niet gevonden` : "") };
}

// Logo's zijn vaak lichte letters in een donker vlak. Lichte pixels die links én rechts door donker
// worden ingesloten worden inkt, de rest papier: zo houdt Tesseract alleen de logoletters over.
function logoLetters(src, frac = 0.4) {
  const W = src.width, H = Math.round(src.height * frac);
  const p = src.getContext("2d").getImageData(0, 0, W, H).data;
  const c = document.createElement("canvas");
  c.width = W; c.height = H;
  const g = c.getContext("2d");
  const out = g.createImageData(W, H), o = out.data;
  o.fill(255);
  const dark = (x, y) => p[(y * W + x) * 4] < 128;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; ) {
      if (dark(x, y)) { x++; continue; }
      const s = x;
      while (x < W && !dark(x, y)) x++;
      if (s > 0 && x < W && x - s < W * 0.25) for (let k = s; k < x; k++) { const i = (y * W + k) * 4; o[i] = o[i + 1] = o[i + 2] = 0; }
    }
  }
  g.putImageData(out, 0, 0);
  return c;
}

const SKIP = /kassa|bon\b|welkom|bedankt|danken|btw|vat|datum|date|tel\b|www|http|@|filiaal|adres|klant/i;
// Winkelnaam uit een logo (lichte letters in een donker vlak). Alleen bij een zeker resultaat:
// anders blijft de oude, betrouwbare regel gelden (eerste regel van de bon).
function logoName(data) {
  let best = null;
  for (const b of data.blocks || []) for (const p of b.paragraphs) for (const l of p.lines) {
    const text = l.text.replace(/[^\p{L}\p{N}&' -]/gu, " ").replace(/\s+/g, " ").trim();
    const letters = (text.match(/\p{L}/gu) || []).length, digits = (text.match(/\d/g) || []).length;
    if (l.confidence < 80 || letters < 3 || digits > letters / 3 || SKIP.test(text)) continue;
    const h = Math.max(...l.words.map((w) => w.bbox.y1 - w.bbox.y0));
    if (!best || h > best.h) best = { h, text };
  }
  return best ? best.text.slice(0, 30) : "";
}

async function readLocal(file) {
  const t = await getTess(), img = await enhance(file), out = { text: true, blocks: true };
  const main = (await t.recognize(img, {}, out)).data;
  const inv = (await t.recognize(logoLetters(img), {}, out)).data;
  // twee extra leesrondes op andere schalen; bedragen en datums stemmen over alle drie
  await t.setParameters({ tessedit_pageseg_mode: "6" }); // één tekstblok: past bij bonnen
  const wide = (await t.recognize(await enhance(file, "wide"))).data.text;
  await t.setParameters({ tessedit_pageseg_mode: "3" });
  const nat = (await t.recognize(await enhance(file, "nat"))).data.text;
  const all = [main.text, wide, nat].join("\n");
  const r = parseReceiptText(all, findStore(all + "\n" + inv.text) ? "" : logoName(inv));
  if (!findStore(all) && findStore(inv.text)) r.winkel = findStore(inv.text);
  return { ...r, ocr: main.text + (inv.text.trim() ? "\n--- logo ---\n" + inv.text : "") };
}

// ---------- bestandsnamen ----------
// %^! worden ook weggehaald: die breken rename.bat
const clean = (s) => s.replace(/[<>:"/\\|?*%^!\x00-\x1f]/g, "").replace(/\s+/g, " ").trim().replace(/[. ]+$/, "");
const ext = (name) => (name.match(/\.[^.]+$/)?.[0] || ".jpg").toLowerCase();

const baseName = (r) => `${/^\d{8}$/.test(r.datum) ? r.datum : "datum onbekend"} ${clean(r.winkel) || "onbekend"}`;

// rename.bat: hernoemt de originele foto's in hun eigen map. Duplicaat-veilig: bestaat de naam al,
// dan " (2)", " (3)" enz. Niets wordt overschreven.
export function renameBat(list) {
  const q = (s) => s.replace(/%/g, "%%%%"); // % door bat én door `call` heen: vier keer
  const lines = list.map((r) => `call :doren "${q(r.file.name)}" "${baseName(r)}" "${ext(r.file.name)}"`);
  return [
    "@echo off",
    "rem Hernoemt kassabonfoto's naar \"JJJJMMDD winkel.jpg\". Zet dit bestand in de map met de foto's en dubbelklik.",
    "rem Bestaat een naam al, dan wordt \" (2)\", \" (3)\" enz. toegevoegd. Er wordt nooit iets overschreven.",
    "chcp 65001 >nul",
    'cd /d "%~dp0"',
    ...lines,
    "echo Klaar.",
    "pause",
    "goto :eof",
    "",
    ":doren",
    'set "src=%~1"',
    'set "base=%~2"',
    'set "ext=%~3"',
    'if not exist "%src%" (echo Niet gevonden: "%src%"& goto :eof)',
    'set "dst=%base%%ext%"',
    "set n=1",
    ":loop",
    'if not exist "%dst%" goto doit',
    "set /a n+=1",
    'set "dst=%base% (%n%)%ext%"',
    "goto loop",
    ":doit",
    'ren "%src%" "%dst%"',
    "goto :eof",
    "",
  ].join("\r\n");
}

export function newNames(list) {
  const used = new Set();
  return list.map((r) => {
    const base = baseName(r);
    const e = ext(r.file.name);
    let name = base + e, n = 1;
    while (used.has(name.toLowerCase())) name = `${base} (${++n})${e}`;
    used.add(name.toLowerCase());
    return name;
  });
}

// ---------- UI ----------
let sel = null, filter = "all", nextId = 1;
const isBusy = (r) => r.status === "wacht" || r.status.startsWith("bezig");
const isErr = (r) => r.status.startsWith("fout");
const missing = (r) => ["datum", "winkel", "totaal"].filter((k) => (k === "datum" ? !/^\d{8}$/.test(r.datum) : k === "totaal" ? r.totaal === null : !r.winkel));
const needsCheck = (r) => r.status === "klaar" && !r.ok && (r.local || missing(r).length > 0);
const state = (r) => (isErr(r) ? "err" : r.status.startsWith("bezig") ? "busy" : r.status === "wacht" ? "wait" : needsCheck(r) ? "check" : "ok");
const LABEL = { err: "Fout", busy: "Bezig", wait: "Nog lezen", check: "Controleren", ok: "Klaar" };
const fmtDate = (d) => (/^\d{8}$/.test(d) ? `${d.slice(6)}-${d.slice(4, 6)}-${d.slice(0, 4)}` : "");
const money = (v, cur) => { try { return new Intl.NumberFormat("nl-NL", { style: "currency", currency: cur || "EUR" }).format(v); } catch { return `${cur} ${v.toFixed(2)}`; } };
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
const visible = () => rows.filter((r) => filter === "all" || (filter === "check" ? needsCheck(r) : isErr(r)));

function addFiles(files) {
  const imgs = [...files].filter((f) => f.type.startsWith("image/"));
  imgs.sort((a, b) => (a.webkitRelativePath || a.name).localeCompare(b.webkitRelativePath || b.name, "nl", { numeric: true }));
  for (const f of imgs) rows.push({ id: nextId++, file: f, url: URL.createObjectURL(f), status: "wacht", datum: "", winkel: "", totaal: null, valuta: "EUR", opmerking: "" });
  if (!sel && rows.length) sel = rows[0];
  render();
}

// Mappen slepen: bestanden uit submappen ophalen.
async function filesFromDrop(dt) {
  const out = [];
  const walk = async (entry) => {
    if (entry.isFile) out.push(await new Promise((res, rej) => entry.file(res, rej)));
    else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (let batch; (batch = await new Promise((res, rej) => reader.readEntries(res, rej))).length; ) for (const e of batch) await walk(e);
    }
  };
  const entries = [...dt.items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
  if (!entries.length) return [...dt.files];
  for (const e of entries) await walk(e);
  return out;
}

function render() {
  const has = rows.length > 0;
  $("#empty").hidden = has;
  $("#work").hidden = !has;
  $("#bar").hidden = !has;
  if (sel && !rows.includes(sel)) sel = null;
  renderList();
  renderDetail();
  renderBar();
}

function renderList() {
  const names = newNames(rows);
  const nameOf = new Map(rows.map((r, i) => [r, names[i]]));
  $("#n-all").textContent = rows.length;
  $("#n-check").textContent = rows.filter(needsCheck).length;
  $("#n-err").textContent = rows.filter(isErr).length;
  for (const b of document.querySelectorAll(".filters button")) b.setAttribute("aria-selected", b.dataset.filter === filter);
  const items = visible().map((r) => {
    const li = el("li", "item");
    li.setAttribute("aria-selected", r === sel);
    li.onclick = () => select(r);
    const img = el("img"); img.src = r.url; img.alt = ""; img.loading = "lazy";
    const mid = el("div");
    mid.append(el("div", "name", nameOf.get(r)), el("div", "meta", r.status === "klaar" ? [fmtDate(r.datum), r.winkel].filter(Boolean).join(", ") || r.file.name : r.file.name));
    const right = el("div");
    const st = state(r);
    if (r.totaal !== null) right.append(el("div", "amt", money(r.totaal, r.valuta)));
    if (st !== "ok") right.append(el("span", "pill " + st, LABEL[st]));
    li.append(img, mid, right);
    return li;
  });
  if (!items.length) items.push(el("li", "empty-list", filter === "check" ? "Niets meer te controleren." : "Geen fouten."));
  $("#list").replaceChildren(...items);
}

let shown = null, shownStatus = null; // welke bon (en status) staat in het detailvenster
function renderDetail(force) {
  const d = $("#detail");
  if (!sel) { shown = null; d.replaceChildren(el("div", "placeholder", "Kies een bon in de lijst.")); return; }
  if (!force && shown === sel && (shownStatus === sel.status || d.contains(document.activeElement))) { updateDetailHead(); return; }
  shown = sel; shownStatus = sel.status;
  const r = sel;
  const viewer = el("div", "viewer");
  const img = el("img"); img.src = r.url; img.alt = "Foto van " + r.file.name;
  viewer.append(img);
  viewer.title = "Klik om in te zoomen";
  viewer.onclick = () => viewer.classList.toggle("zoom");

  const form = el("div", "form");
  const head = el("header");
  head.append(el("span", "pill"), el("p", "newname"), el("p", "file", r.file.name));
  form.append(head);
  if (isErr(r)) form.append(el("p", "err-msg", r.status.replace(/^fout: /, "Lezen mislukt: ") + ". Vul de gegevens zelf in of lees opnieuw."));

  const field = (k, label, attrs = {}) => {
    const w = el("div", "field"); w.dataset.k = k;
    const id = "f-" + k;
    const lab = el("label", null, label); lab.htmlFor = id;
    const inp = el("input"); inp.id = id; Object.assign(inp, attrs);
    inp.value = k === "totaal" ? (r.totaal === null ? "" : String(r.totaal).replace(".", ",")) : k === "datum" ? fmtDate(r.datum) : r[k];
    inp.oninput = () => {
      const v = inp.value.trim();
      if (k === "totaal") { const n = Number(v.replace(/\s/g, "").replace(",", ".")); r.totaal = v === "" || isNaN(n) ? null : n; }
      else if (k === "datum") { const m = v.match(/^(\d{1,2})[-./](\d{1,2})[-./](\d{4})$/) || v.match(/^(\d{4})(\d{2})(\d{2})$/); r.datum = !m ? "" : m[1].length === 4 ? m[1] + m[2] + m[3] : m[3] + m[2].padStart(2, "0") + m[1].padStart(2, "0"); }
      else r[k] = k === "valuta" ? v.toUpperCase() : v;
      if (r.status !== "klaar" && !isBusy(r)) r.status = "klaar"; // handmatig ingevuld
      renderList(); renderBar(); updateDetailHead();
    };
    inp.onkeydown = (e) => { if (e.key === "Enter") approve(); };
    w.append(lab, inp);
    return w;
  };
  const row2 = el("div", "row2");
  row2.append(field("totaal", "Totaal", { inputMode: "decimal", placeholder: "0,00" }), field("valuta", "Valuta", { maxLength: 3 }));
  form.append(field("datum", "Datum", { placeholder: "dd-mm-jjjj" }), field("winkel", "Winkel"), row2, field("opmerking", "Opmerking"));

  if (r.ocr) {
    const det = el("details", "ocr");
    det.append(el("summary", null, "Herkende tekst"), el("pre", null, r.ocr.trim() || "(geen tekst herkend)"));
    form.append(det);
  }

  const actions = el("div", "form-actions");
  const ok = el("button", "btn primary", "Klopt, volgende"); ok.onclick = approve;
  const del = el("button", "btn ghost", "Verwijderen"); del.onclick = () => remove(r);
  actions.append(ok, del);
  form.append(actions, el("p", "kbd", "Enter bevestigt. Pijltjes in de lijst wisselen van bon."));
  d.replaceChildren(viewer, form);
  updateDetailHead();
}

function updateDetailHead() {
  if (!sel) return;
  const st = state(sel), pill = $("#detail .pill");
  if (!pill) return;
  pill.className = "pill " + st; pill.textContent = LABEL[st];
  $("#detail .newname").textContent = newNames(rows)[rows.indexOf(sel)];
  const miss = sel.status === "klaar" ? missing(sel) : [];
  for (const f of document.querySelectorAll("#detail .field")) f.classList.toggle("missing", miss.includes(f.dataset.k));
}

function renderBar() {
  const done = rows.filter((r) => !isBusy(r)).length, read = rows.filter((r) => r.status === "klaar").length;
  const busy = rows.some((r) => r.status.startsWith("bezig"));
  $("#prog").style.transform = `scaleX(${rows.length ? done / rows.length : 0})`;
  const parts = [`${rows.length} ${rows.length === 1 ? "bon" : "bonnen"}`];
  if (busy) parts.push(`${done} van ${rows.length} gelezen`);
  else {
    const c = rows.filter(needsCheck).length, e = rows.filter(isErr).length, w = rows.filter((r) => r.status === "wacht").length;
    if (w) parts.push(`${w} nog te lezen`);
    if (c) parts.push(`${c} te controleren`);
    if (e) parts.push(`${e} mislukt`);
    if (!w && !c && !e && read) parts.push("alles gecontroleerd");
  }
  $("#summary").textContent = parts.join(", ");
  const sums = {};
  for (const r of rows) if (r.totaal !== null) sums[r.valuta] = (sums[r.valuta] || 0) + r.totaal;
  const [main, ...rest] = Object.entries(sums).sort((a, b) => (a[0] === "EUR" ? -1 : b[0] === "EUR" ? 1 : 0));
  $("#sum").replaceChildren(...(main ? [el("small", null, "Totaal"), document.createTextNode(money(main[1], main[0]) + rest.map(([c, v]) => " + " + money(v, c)).join(""))] : []));
  $("#run").disabled = busy || !rows.some((r) => r.status !== "klaar");
  $("#run").textContent = busy ? "Bezig met lezen…" : rows.some((r) => r.status === "klaar") && rows.some((r) => r.status !== "klaar") ? "Rest lezen" : "Bonnen lezen";
  $("#dl").disabled = busy || !rows.length;
}

function select(r, focusList) {
  sel = r;
  renderList(); renderDetail(true);
  $("#list .item[aria-selected=true]")?.scrollIntoView({ block: "nearest" });
  if (focusList) $("#list").focus();
}
function approve() {
  if (!sel) return;
  sel.ok = true;
  if (sel.status !== "klaar" && !isBusy(sel)) sel.status = "klaar";
  const list = visible(), i = list.indexOf(sel);
  const next = filter === "all" ? list[i + 1] : visible().find((r) => r !== sel) ;
  render();
  if (next) select(next);
  $("#f-datum")?.focus();
}
function remove(r) {
  const list = visible(), i = list.indexOf(r);
  URL.revokeObjectURL(r.url);
  rows.splice(rows.indexOf(r), 1);
  sel = list[i + 1] || list[i - 1] || null;
  render();
}
$("#list").onkeydown = (e) => {
  if (!["ArrowDown", "ArrowUp"].includes(e.key)) return;
  e.preventDefault();
  const list = visible(), i = list.indexOf(sel);
  const n = list[Math.max(0, Math.min(list.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))];
  if (n) select(n, true);
};
for (const b of document.querySelectorAll(".filters button")) b.onclick = () => { filter = b.dataset.filter; const v = visible(); if (!v.includes(sel)) sel = v[0] || sel; render(); };

const engine = () => document.querySelector("input[name=engine]:checked").value;
function showEngine() {
  const e = engine();
  $("#keyrow").hidden = e === "local";
  $("#gemrow").hidden = e !== "gemini";
  $("#key").placeholder = e === "claude" ? "sk-ant-…" : "AIza…";
  $("#keylabel").textContent = e === "claude" ? "Anthropic API-key" : "Google AI Studio API-key";
  for (const n of document.querySelectorAll("[data-for]")) n.hidden = n.dataset.for !== e;
}

async function runAll() {
  const e = engine(), key = $("#key").value.trim();
  if (e !== "local" && !key) { $("#key").setCustomValidity("Vul je API-key in om bonnen te lezen."); $("#key").reportValidity(); return; }
  let read, parallel;
  if (e === "claude") {
    const client = new Anthropic({ apiKey: key, dangerouslyAllowBrowser: true, maxRetries: 3 });
    read = (f) => readClaude(client, f); parallel = 4;
  } else if (e === "gemini") {
    const model = $("#gemmodel").value.trim();
    read = (f) => readGemini(key, model, f); parallel = 2;
  } else {
    read = readLocal; parallel = 1; // OCR is zwaar voor de processor
  }
  const todo = rows.filter((r) => r.status !== "klaar");
  todo.forEach((r) => (r.status = "bezig"));
  if (!sel) sel = todo[0];
  render();
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const r = todo[next++];
      try {
        r.status = "bezig…";
        render();
        Object.assign(r, await read(r.file), { status: "klaar", ok: false, local: e === "local" });
      } catch (err) {
        r.status = "fout: " + (err.status === 401 ? "ongeldige API-key" : err?.message ?? String(err));
      }
      render();
    }
  };
  await Promise.all(Array.from({ length: parallel }, worker));
  render();
}

async function download() {
  const btn = $("#dl"), label = btn.textContent;
  btn.disabled = true; btn.textContent = "Zip maken…";
  try {
    const names = newNames(rows);
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Kassabonnen", { views: [{ state: "frozen", ySplit: 1 }] });
    ws.columns = [
      { header: "Nr", width: 5 }, { header: "Origineel bestand", width: 24 }, { header: "Nieuwe naam", width: 34 },
      { header: "Datum", width: 12, style: { numFmt: "dd-mm-yyyy" } }, { header: "Winkel", width: 22 },
      { header: "Totaalbedrag", width: 13, style: { numFmt: "#,##0.00" } }, { header: "Valuta", width: 8 },
      { header: "Opmerking", width: 60 },
    ];
    ws.getRow(1).font = { bold: true };
    rows.forEach((r, i) => {
      const d = /^\d{8}$/.test(r.datum) ? new Date(Date.UTC(+r.datum.slice(0, 4), +r.datum.slice(4, 6) - 1, +r.datum.slice(6))) : null;
      ws.addRow([i + 1, r.file.name, names[i], d, r.winkel, r.totaal, r.valuta, isErr(r) ? `${r.status}; ${r.opmerking}` : r.opmerking]);
    });
    ws.autoFilter = "A1:H1";
    const zip = new JSZip();
    zip.file("kassabonnen.xlsx", await wb.xlsx.writeBuffer());
    zip.file("rename.bat", renameBat(rows));
    rows.forEach((r, i) => zip.file("fotos/" + names[i], r.file)); // originele bytes, nieuwe naam
    const blob = await zip.generateAsync({ type: "blob" });
    const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: "kassabonnen.zip" });
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  } finally {
    btn.textContent = label; btn.disabled = false;
  }
}

function wipe() {
  if (rows.length && !confirm(`Alle ${rows.length} bonnen en je API-key wissen?`)) return;
  rows.forEach((r) => URL.revokeObjectURL(r.url));
  rows = []; sel = null; filter = "all";
  $("#key").value = "";
  tess?.terminate();
  tess = null;
  render();
}
for (const r of document.querySelectorAll("input[name=engine]")) r.onchange = showEngine;
showEngine();

for (const id of ["#folder", "#files", "#more"]) $(id).onchange = (e) => { addFiles(e.target.files); e.target.value = ""; };
$("#run").onclick = runAll;
$("#dl").onclick = download;
$("#wipe").onclick = wipe;
$("#key").oninput = () => $("#key").setCustomValidity("");

// Overal op de pagina kunnen slepen
let depth = 0;
const veil = $("#dropveil");
addEventListener("dragenter", (e) => { if (e.dataTransfer?.types.includes("Files")) { depth++; veil.hidden = false; } });
addEventListener("dragleave", () => { if (--depth <= 0) { depth = 0; veil.hidden = true; } });
addEventListener("dragover", (e) => e.preventDefault());
addEventListener("drop", async (e) => { e.preventDefault(); depth = 0; veil.hidden = true; addFiles(await filesFromDrop(e.dataTransfer)); });
window.onbeforeunload = () => (rows.length ? true : undefined);
render();
