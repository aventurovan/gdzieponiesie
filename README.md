# gdzieponiesie.pl

- `public/` – strona (to trafia na hosting Kylos)
- `public/gps/` – nawigacja kamper (PWA, gdzieponiesie.pl/gps), używa Workera `/gps/route`
- `cloudflare/worker.js` – Worker `gdzieponiesie-api` (wklejany ręcznie w Cloudflare, nie idzie na hosting)
- `.github/workflows/deploy.yml` – wysyłka `public/` na hosting przez FTP, **uruchamiana ręcznie**
  (Actions → Wdrożenie na Kylos → Run workflow)

Po zmianie `assets/app.js` lub `assets/style.css` podbij `?v=` w `public/index.html`.

## Źródła danych (Worker `gdzieponiesie-api`, magazyn KV `NK`)

| Dane | Źródło | Jak trafia do Workera |
|---|---|---|
| Trasy, wysokości | OpenRouteService – **`https://api.heigit.org/openrouteservice`** (stary `api.openrouteservice.org` od grudnia 2026 zwraca 410 Gone → błąd GP-1410) | na żądanie, trasy w KV `route:*` na 30 dni; sekret `ORS_API_KEY` |
| Miejscowości | GeoNames (`cloudflare/miasta.json`) | `geonames.yml` co kwartał |
| Ceny paliw UE (27 krajów) | Komisja Europejska – Weekly Oil Bulletin, plik „Weekly prices with Taxes” | `paliwa.yml` co piątek → KV `fuel_eu` |
| Ceny paliw poza UE, kolejki na granicach | nakordoni.eu (plan Explorer, limit 200 zapytań/dobę) | cron Workera co 3 h → KV `fuel`, `borders`; sekret `NAKORDONI_KEY` |

nakordoni.eu daje dane tylko dla krajów zatwierdzonych na koncie (od 16.12.2026: RS, MK, BA, NO; każdy kolejny 2 €/mies.).
Lista jest w Workerze jako `NK_APPROVED` – po zmianie krajów w portalu nakordoni.eu zmień ją też tam. Kolejki pobierane są
tylko dla granic, których oba kraje są na liście (teraz RS–MK i RS–BA). Ceny ręczne: panel `admin.html` → Paliwa.
