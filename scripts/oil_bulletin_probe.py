#!/usr/bin/env python3
"""Podgląd pliku Weekly Oil Bulletin (KE): arkusze i pierwsze wiersze – do ustalenia układu."""
import io, re, sys, urllib.request
import openpyxl
UA = {'User-Agent': 'gdzieponiesie.pl (ceny paliw, GitHub Actions)'}
def get(u):
    return urllib.request.urlopen(urllib.request.Request(u, headers=UA), timeout=120).read()
page = get('https://energy.ec.europa.eu/data-and-analysis/weekly-oil-bulletin_en').decode('utf-8', 'replace')
links = sorted(set(re.findall(r'href="([^"]+?\.xlsx[^"]*)"', page)))
print('LINKI XLSX:'); [print(' ', l) for l in links]
for l in links[:4]:
    u = l if l.startswith('http') else 'https://energy.ec.europa.eu' + l
    try:
        data = get(u.replace('&amp;', '&'))
    except Exception as e:
        print('BŁĄD', u, e); continue
    wb = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    print('\n=== PLIK', u[-90:], len(data), 'B; arkusze:', wb.sheetnames)
    for ws in wb.worksheets[:3]:
        print('--- arkusz', ws.title)
        for i, row in enumerate(ws.iter_rows(values_only=True)):
            if i >= 14: break
            print([c for c in row[:14]])
