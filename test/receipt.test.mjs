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
  // 2607-set (Vomar): Subtotaal is niet het totaal, grote "Totaal" vaak onleesbaar, logo niet als tekst
  ["mas\nMARKT\nFiliaal: Van Danplein 9\n70564 - 26/07/2026 11:30\nsubtotaal 18,97\n‚ STotaal (6,31\nì visa Debit 15,31\nTOTAAL INCL.BTW TOTAAL BEDRAG BTU-TOTAAL\n15,31 14,05 1,26\nTotaal: 15,31 EUR", { winkel: "Vomar", totaal: 15.31, datum: "20260726" }],
  ["| VOORDEEL\n| MARKT\n| Subtotaal 14,03\n$Totaal 4,5\nVisa Debit 4,15\nTOTAAL INCL.BTU TOTAAL BEDRAG BTU-TOTAAL\n9,75 8,4 0,8\nTotaal: 4.75 EUR", { winkel: "Vomar", totaal: 9.75 }],
  ["hant Oasshrijving Priss Bedrag\nFiliaal: Van Danplgin 9\nSubtotaa) 24,77\nTotaal 0,1\nVisa Debit 21,7\notaal: 21,77 EUR", { winkel: "Vomar", totaal: 21.77 }],
  ["Filiaal: Van Danplgin 9\nSubtotaa) 24,17\nTotaal HBI\nVisa Deit 2,71\nTOTAAL JC .IU IUIKAL BLORAG BTW-TOTAAL\noiaal: 21,77 EUR", { totaal: 21.77 }],
  ["‚OO\n|\nProostwetering 80 L\n3543 AJ Utrecht\nwww.bapsangbbq.nl\nTotaal 137,85", { winkel: "Bapsang", totaal: 137.85 }],
  ["Subtotaal 73,49\n{Totaal 34\n| Visa Debit 3,49\n{TOTAAL INCL.BTU _ TOTAAL BEDRAG BTW-TOTAAL\n| -3,49 -3,20 -0,29\nTERUGBETALING\n| Totaal: 3,49 EUR\nTelefoon: 0299-606824", { winkel: "Vomar", totaal: -3.49 }],
  // OCR-cijferfouten (3/9, 8/0, 7/1): de rekensom netto + btw of subtotaal - voordeel beslist
  ["vouw voordeel 46\nTotaal 20,64\nVisa Debit 20:54\nTOTAAL INCL .BTY TOTAAL BEDRAG BIW-TOTAAL\n20,54 18,84 1,70", { totaal: 20.54 }],
  ["Subtotaal 10,78\n| Jouw voordeel LM\nVisa Debit EN\n| TOTAAL INCL.BTW TOTAAL BEDRAG BTU-TOTAAL\n9,30 7,61 0,69\nTotaal: 8,30 EUR", { totaal: 8.3 }],
  ["Subtotaal 14,03\n| Jouw voordeel 4,28\n5Totaal 4,5\nVisa Debit 4,15\nTotaal: 4.75 EUA\n9,75 8,94 0,81", { totaal: 9.75 }],
  ["N| Subtotaal 14,68\n| au voordeel LN\n> Totaal 1,8\n| Vise Debit 11,8\nò TOTAAL TNCL.BTU TOTAAL BEDRAG BTH-TOTAAL\n4 11,98 10,99 0,99", { totaal: 11.98 }],
  ["| Subtotaal 56,20\n> Ju orde 27\n| Visa Debit 43,93\n| TOTAAL ACL. TU TOTAAL BEDRAG BTU-TOTAAL\n| 43,93 40,04 3,69\nTotaal: 49,93 EUR", { totaal: 43.93 }],
  // Action (logo niet gelezen; "P400Plus" is geen Plus), parkeerkwitantie ("Total net" is zonder btw)
  ["1006 Purmerend\nVan Damplein 8\nTOTAAL [1] 1,33\nBETAALMETHODE |\nPIN 1,33\nP400Plus-806432187\nTotaal € 1.53", { winkel: "Action", totaal: 1.33 }],
  ["Witantie\narkeerbedrijf VU-VUmc bv\nDatum 20-08-2026 15:40\nBedrag 7,00 EUR\nGegeven 7,00 EUR\nTotaal:\n7,00 EUR\nTotal net 5,19 EUR", { winkel: "Parkeren VUmc", totaal: 7, datum: "20260820" }],
  ["KWItant1e\nParkeerbsdijf Wabe\nDatum 17-09-2026 11:04\nBedrag 5,00 EUR", { winkel: "Parkeren VUmc" }],
  // winkel die het hoogst staat wint: Chun zit in de Bijenkorf; "lidl" onderaan is ruis
  ["Chun Café de Bijenkorf\nWarmoesstraat 170\nTotal €12.00\nAmount due €72.00\nIncl. €72.00", { winkel: "Chun" }],
  ["e Bijenkorf É)\nDE BIJEN\nChun DIVERSEN CC\nTotaal EUR 72.00", { winkel: "de Bijenkorf", totaal: 72 }],
  ["EA EÒ\npoor laan\n2132 MD HOOFDDORP\nTOTAAL € 116,97\nwww fieten, info", { winkel: "Fieten Olie", totaal: 116.97 }],
  ["xk Noodle Works **\nJansplaats 16\nContant 31,10", { winkel: "Noodle Works", totaal: 31.1 }],
  ["MARKT\nFiliaal: Van Danplein 9\nVisa Debit 56,79\n| ROCCO] 2,50 lidl", { winkel: "Vomar" }],
];
let fail = 0;
for (const [text, want] of cases) {
  const got = parseReceiptText(text);
  for (const [k, v] of Object.entries(want)) if (got[k] !== v) { fail++; console.log("FOUT", k, "kreeg", got[k], "verwacht", v, "in", JSON.stringify(text.slice(0, 30))); }
}
console.log(fail ? `${fail} fout` : `alle ${cases.length} bonnen goed`);
if (fail) process.exit(1);
