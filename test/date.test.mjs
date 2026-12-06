// bundle main.js's findDate for node: stub the DOM-dependent parts
const src = (await import("node:fs")).readFileSync(new URL("../src/main.js", import.meta.url), "utf8");
const start = src.indexOf("// ---------- datum ----------"), end = src.indexOf("export function parseReceiptText");
const code = src.slice(start, end).replace('document.querySelector("#order")?.value', "undefined");
const { findDate } = await import("data:text/javascript," + encodeURIComponent(code));
const cases = [
  ["06.29.2024 14:02", "mdy", "20240629"],
  ["06.05.2024", "mdy", "20240605"],
  ["06.05.2024", "dmy", "20240506"],
  ["29-06-2024", "mdy", "20240629"],      // ondubbelzinnig
  ["O6.29.2O24", "mdy", "20240629"],      // OCR: O voor 0
  ["06 . 29 . 24", "mdy", "20240629"],    // spaties, 2-cijferig jaar
  ["Bon 1234 Kassa 2\n12.03.2024 10:15", "mdy", "20241203"],
  ["2024-06-29", "mdy", "20240629"],
  ["29 jun 2024", "mdy", "20240629"],
  ["20240629", "mdy", "20240629"],
  ["TOTAAL 13.45\n02.30.2024", "mdy", ""], // 30 feb bestaat niet
  ["29-96-2924 14:02", "dmy", "20240629"],          // OCR: 0 als 9 gelezen
  ["Datum: 23.91.2024 10:31", "dmy", "20240123"],
  ["kassa 29-06-2024\n12-99-2024", "dmy", "20240629"], // echte datum wint van gerepareerde
  ["1/3/1905      17:58:55     4000037", "dmy", "19050301"], // demobon Exact
  ["artikel 12/03/1985\nkassa 05-06-2024", "dmy", "20240605"], // recente datum gaat voor
  ["Datum: 07/04/2024\nbetaald 03/02/2024", "mdy", "20240704"], // regel met 'datum' wint
  // drie leesrondes: één leest 18/08 als 18/06, de andere twee goed
  ["82190 Demi - 18/06/2026 12:29\n82190 Demi - 18/08/2026 12:29\nDatum: 18/08/2026 12:30", "dmy", "20260818"],
];
let fail = 0;
for (const [t, o, want] of cases) { const got = findDate(t, o); if (got !== want) { fail++; console.log("FOUT", JSON.stringify(t), o, "kreeg", got, "verwacht", want); } }
console.log(fail ? `${fail} fout` : `alle ${cases.length} goed`);
if (fail) process.exit(1);
