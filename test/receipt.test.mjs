// Controleert winkel, datum en bedrag uit (OCR-)tekst van echte voorbeeldbonnen.
import { readFileSync } from "node:fs";
const src = readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
const code = src.slice(src.indexOf("const STORES"), src.indexOf("// Logo's zijn vaak")).replace('document.querySelector("#order")?.value', "undefined");
const { parseReceiptText } = await import("data:text/javascript," + encodeURIComponent(code));
const cases = [
  // Gastrofix: "Totaal" afgekapt, € gelezen als 8
  ["GASTROFIX\n]\nRestaurant GASTROFIA\nBon 47 8 mei 2018 11:41\nIx Lipton Ice Tea 20 €7,00\nlx Hertog Jan Weizener €3,00 €3,00\nTotaal: 7,\nContant 7,608", { winkel: "GASTROFIX", datum: "20180508", totaal: 7.6 }],
  ["bruna\nMarktplein 17\nTotaal 1 stuks 9,99\nCONTANT EURO 9,99\nFiliaal Verk Bon Datum Tijd\n0921/01 ******* 4154 02-12-2017 15:04", { winkel: "Bruna", datum: "20171202", totaal: 9.99 }],
  ["E-POS Globe\n1/3/1905 17:58:55 4000037\nTotal 6545,00\nCash 6545,00", { datum: "19050301", totaal: 6545 }],
  ["MediaMarkt\nTV 1.299,00\nTOTAAL 1.299,00\n03-03-2024", { winkel: "MediaMarkt", totaal: 1299 }],
  ["H&M\nRetour\nTOTAAL -15,43\n11.08.2023", { winkel: "H&M", totaal: -15.43, datum: "20230811" }],
];
let fail = 0;
for (const [text, want] of cases) {
  const got = parseReceiptText(text);
  for (const [k, v] of Object.entries(want)) if (got[k] !== v) { fail++; console.log("FOUT", k, "kreeg", got[k], "verwacht", v, "in", JSON.stringify(text.slice(0, 30))); }
}
console.log(fail ? `${fail} fout` : `alle ${cases.length} bonnen goed`);
if (fail) process.exit(1);
