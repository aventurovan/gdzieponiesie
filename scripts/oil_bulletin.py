#!/usr/bin/env python3
"""
Ceny paliw w UE z Weekly Oil Bulletin Komisji Europejskiej → paliwa-ue.json (format jak KV „fuel_eu” Workera).
Źródło: https://energy.ec.europa.eu/data-and-analysis/weekly-oil-bulletin_en – plik „Weekly prices with Taxes”
(średnie ceny konsumenckie z podatkami, EUR za 1000 l, 27 krajów UE, nowe dane co tydzień).
"""
import io, json, re, sys, urllib.request, datetime
import openpyxl

PAGE = 'https://energy.ec.europa.eu/data-and-analysis/weekly-oil-bulletin_en'
UA = {'User-Agent': 'gdzieponiesie.pl (ceny paliw, GitHub Actions)'}
ISO = {'Austria': 'AT', 'Belgium': 'BE', 'Bulgaria': 'BG', 'Croatia': 'HR', 'Cyprus': 'CY', 'Czechia': 'CZ', 'Czech Republic': 'CZ',
       'Denmark': 'DK', 'Estonia': 'EE', 'Finland': 'FI', 'France': 'FR', 'Germany': 'DE', 'Greece': 'GR', 'Hungary': 'HU',
       'Ireland': 'IE', 'Italy': 'IT', 'Latvia': 'LV', 'Lithuania': 'LT', 'Luxembourg': 'LU', 'Malta': 'MT', 'Netherlands': 'NL',
       'Poland': 'PL', 'Portugal': 'PT', 'Romania': 'RO', 'Slovakia': 'SK', 'Slovenia': 'SI', 'Spain': 'ES', 'Sweden': 'SE'}

def get(u):
    return urllib.request.urlopen(urllib.request.Request(u, headers=UA), timeout=120).read()

page = get(PAGE).decode('utf-8', 'replace')
link = next((l for l in re.findall(r'href="([^"]+?\.xlsx[^"]*)"', page) if re.search(r'prices(%20|\s|_)+with(%20|\s|_)+taxes', l, re.I)), None)
if not link:
    sys.exit('Nie znaleziono pliku „Weekly prices with Taxes” na stronie KE')
url = (link if link.startswith('http') else 'https://energy.ec.europa.eu' + link).replace('&amp;', '&')
ws = openpyxl.load_workbook(io.BytesIO(get(url)), read_only=True, data_only=True).worksheets[0]
rows = list(ws.iter_rows(values_only=True))

head = [str(c or '').lower() for c in rows[0]]
col = lambda *keys: next(i for i, h in enumerate(head) if all(k in h for k in keys))
c95, cdi, clpg = col('euro-super', '95'), col('automotive gas oil'), col('lpg')
date = next((r[0] for r in rows[:5] if isinstance(r[0], datetime.datetime)), None)
if not date:
    sys.exit('Brak daty notowania w pliku')

out = {}
for r in rows:
    cc = ISO.get(str(r[0] or '').strip())
    if not cc:
        continue
    eur_l = lambda v: round(float(v) / 1000, 3) if isinstance(v, (int, float)) and v > 0 else None
    d = {'country': cc, 'currency': 'EUR', 'petrol': eur_l(r[c95]), 'diesel': eur_l(r[cdi]), 'lpg': eur_l(r[clpg]), 'updated': date.date().isoformat()}
    if d['petrol'] or d['diesel']:
        out[cc] = d

# kontrola sensowności: ceny 0,8–3,5 €/l, co najmniej 20 krajów
bad = [c for c, d in out.items() for t in ('petrol', 'diesel') if d[t] and not 0.8 < d[t] < 3.5]
if len(out) < 20 or bad:
    sys.exit(f'Podejrzane dane: {len(out)} krajów, poza zakresem: {bad}')

data = {'source': 'European Commission – Weekly Oil Bulletin', 'url': PAGE, 'date': date.date().isoformat(),
        'fetched': datetime.datetime.utcnow().replace(microsecond=0).isoformat() + 'Z', 'byCountry': dict(sorted(out.items()))}
json.dump(data, open('paliwa-ue.json', 'w'), ensure_ascii=False, indent=1)
print(f"Notowanie z {data['date']}: {len(out)} krajów. PL: {out.get('PL')}")
