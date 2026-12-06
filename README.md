# Kassabonnen → Excel

Een webpagina, zonder eigen server. Je uploadt foto's van kassabonnen en krijgt `kassabonnen.zip` terug. Daarin zitten:
- `kassabonnen.xlsx` met per bon de datum, de winkel en het totaalbedrag;
- `rename.bat`: zet hem in de map met je originele foto's en dubbelklik. Hij hernoemt ze naar `JJJJMMDD winkel.jpg`. Bestaat een naam al, dan komt er " (2)", " (3)" enzovoort achter. Er wordt nooit iets overschreven;
- de map `fotos/`, met kopieën van de foto's die al hernoemd zijn.

## Drie manieren om te lezen
| Keuze | Nauwkeurigheid | Kosten | Waar gaan je foto's heen |
|---|---|---|---|
| Claude API | hoog | een paar cent per bon | alleen naar Anthropic |
| Gratis API (Gemini) | goed | gratis (met limieten) | naar Google; in de gratis tier mag Google de data gebruiken om hun producten te verbeteren |
| Lokaal (OCR) | matig, dus goed controleren | gratis | nergens heen, alles gebeurt in je browser |

## Privacy
- De app slaat niets op. Er is geen account en er zijn geen cookies, en de app gebruikt localStorage en IndexedDB niet. Tesseract staat met `cacheMethod: none` ingesteld, zodat ook de taaldata niet wordt bewaard.
- Je API-key blijft alleen in het tabblad. Sluit je het tabblad, dan is alles weg.
- Een Content-Security-Policy in `index.html` zorgt dat de pagina alleen met zichzelf, `api.anthropic.com` en `generativelanguage.googleapis.com` kan praten.

## Bouwen en lokaal draaien
```
npm ci
npm run build
python -m http.server 8765 --directory public
```

## Online zetten
- **GitLab Pages:** push deze map naar een GitLab-project. `.gitlab-ci.yml` bouwt de site en publiceert `public/`.
- **GitHub Pages:** elke push naar `main` bouwt en publiceert de site automatisch via `.github/workflows/pages.yml`.
