#!/usr/bin/env python3
"""Reemplazo CONSISTENTE de datos personales en fixtures/tests/tools de facturas.
Texto plano: no reformatea JSON, no toca coordenadas. Informa cuentas por archivo.

La tabla «dato real → dato falso» NO vive en el repositorio (el repo es público): se lee
de un archivo privado, por defecto ~/.stockflow-privado/anonimizar-mapa.json, o de la ruta
de la variable ANONIMIZAR_MAPA. Formato: lista JSON de pares [«real», «falso»], con las
cadenas más largas primero. Sin ese archivo el script no hace nada."""
import glob, json, os, re, sys

RAIZ = os.path.abspath(os.path.join(os.path.dirname(__file__), '..', '..'))
RUTA_MAPA = os.environ.get('ANONIMIZAR_MAPA') or os.path.expanduser('~/.stockflow-privado/anonimizar-mapa.json')
if not os.path.isfile(RUTA_MAPA):
    sys.exit(f'No encuentro la tabla privada de reemplazos ({RUTA_MAPA}). No se hizo nada.')
with open(RUTA_MAPA, encoding='utf-8') as f:
    MAPA = [tuple(par) for par in json.load(f)]

archivos = sorted(
    glob.glob(f'{RAIZ}/apps/desktop/electron/__tests__/fixtures/facturas/**/*.txt', recursive=True)
    + glob.glob(f'{RAIZ}/apps/desktop/electron/__tests__/fixtures/facturas/**/*.json', recursive=True)
    + glob.glob(f'{RAIZ}/apps/desktop/electron/__tests__/facturas*.smoke.ts')
    + [f'{RAIZ}/tools/ocr-facturas/{n}' for n in ('hallazgos-r2.json', 'RESULTADOS.md')]
)

total = {}
for ruta in archivos:
    with open(ruta, encoding='utf-8', newline='') as f:
        orig = f.read()
    txt = orig
    cuentas = []
    for de, a in MAPA:
        n = txt.count(de)
        if n:
            txt = txt.replace(de, a)
            cuentas.append(f'{de!r}×{n}')
    if ruta.endswith('facturas.smoke.ts'):
        n = len(re.findall(r'\btabisi\b', txt))
        if n:
            txt = re.sub(r'\btabisi\b', 'fernandez', txt)
            cuentas.append(f'identificador tabisi×{n}')
    if txt != orig:
        with open(ruta, 'w', encoding='utf-8', newline='') as f:
            f.write(txt)
        rel = os.path.relpath(ruta, RAIZ)
        total[rel] = cuentas
        print(f'{rel}\n    ' + '\n    '.join(cuentas))

print(f'\n{len(total)} archivos modificados')
