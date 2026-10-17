#!/usr/bin/env python3
"""
Completar `articles.notes` de una base StockFlow con `ARTICULO.OBSERVA` de
StockFácil — corrección de DATOS para una migración hecha antes del 17-oct-2026
(`migrar.py` leía OBSERVA pero no lo escribía). No cambia el producto.

USO (en la Mac, siempre sobre copias)
    # 1) motor Firebird con la base del cliente (copia el .GDB, no lo toca)
    python3 migrar.py servidor /ruta/DBPV.GDB

    # 2) sacar las notas, con el MISMO código que migrar.py le dio a cada artículo
    python3 completar-notas.py exportar /carpeta/notas.json

    # 3) qué pasaría / aplicar sobre una base StockFlow (respaldo antes de escribir)
    python3 completar-notas.py simular /ruta/stockflow.db /carpeta/notas.json
    python3 completar-notas.py aplicar /ruta/stockflow.db /carpeta/notas.json [--informe /carpeta]

    # 4) carpeta lista para la PC servidor (Windows) del cliente: corre con el
    #    propio StockFlow.exe como Node, sin instalar nada
    python3 completar-notas.py paquete /carpeta/notas.json /carpeta/salida "NOMBRE DEL COMERCIO"

REGLAS
  - Se busca cada artículo por su código (`articles.barcode`), que es el que
    `migrar.py` armó desde CODIGO2 → CODIGO → EAN interno; acá se reproduce esa
    misma asignación fila por fila para no depender de la descripción.
  - `notes` vacío → se completa. `notes` ya tiene la nota → sin cambio
    (idempotente: correrlo dos veces no duplica). `notes` con otra cosa (algo
    que el comercio escribió después) → la nota se AGREGA al final, en una
    línea nueva; nunca se pisa.
  - NO se toca `updated_at`: las terminales leen la base del servidor en cada
    consulta y el catálogo web no publica las notas (y usa `updated_at` como
    marca de agua: tocarlo republicaría todo el catálogo).
  - Antes de escribir se hace un respaldo consistente con la API de backup de
    SQLite (vale aunque haya -wal/-shm) en `<carpeta de la base>/backups/`.
  - Todo en una transacción; queda un renglón en Auditoría (área Artículos).
"""
from __future__ import annotations

import json
import os
import re
import shutil
import sqlite3
import sys
import uuid
from datetime import datetime

AQUI = os.path.dirname(os.path.abspath(__file__))

CAMPOS = ["IDARTICULO", "CODIGO", "CODIGO2", "DETALLE", "OBSERVA"]


# ---------------------------------------------------------------- utilidades

def normalizar(obs) -> str:
    """OBSERVA tal como conviene guardarlo: saltos de línea unificados, sin
    espacios colgando a los costados de cada línea, sin líneas vacías al borde."""
    if obs is None:
        return ""
    s = str(obs).replace("\r\n", "\n").replace("\r", "\n")
    lineas = [ln.strip() for ln in s.split("\n")]
    return "\n".join(lineas).strip()


def contiene_bloque(notes: str, nota: str) -> bool:
    """La nota ya está, como bloque entero de líneas (no como pedazo de otra)."""
    return ("\n" + normalizar(notes) + "\n").find("\n" + nota + "\n") >= 0


def ahora_txt() -> str:
    return datetime.now().strftime("%Y%m%d-%H%M%S")


# ------------------------------------------------------------------ exportar

def exportar(salida: str) -> None:
    sys.path.insert(0, AQUI)
    from migrar import conectar, leer, txt, ean13_interno  # noqa: E402

    con = conectar()
    usados: set[str] = set()

    def ean_libre(n: int) -> str:
        cod = ean13_interno(n)
        while cod in usados:
            n += 1
            cod = ean13_interno(n)
        usados.add(cod)
        return cod

    # Misma lectura y mismo orden que migrar.py (SELECT sin ORDER BY sobre la
    # misma base da el mismo orden), misma regla de código: así el código que
    # sale de acá es el que tiene el artículo en StockFlow.
    filas = leer(con, "ARTICULO", CAMPOS)
    total, notas = 0, []
    for r in filas:
        total += 1
        cand = ""
        for campo in ("CODIGO2", "CODIGO"):
            v = txt(r[campo])
            if not v or set(v) <= {"0"} or v in usados:
                continue
            if re.match(r"^[0-9.]+E\+?[0-9]+$", v, re.IGNORECASE):
                continue
            cand = v
            break
        barcode = cand or ean_libre(r["IDARTICULO"] or 0)
        usados.add(barcode)
        desc = txt(r["DETALLE"]) or f"Artículo sin descripción #{r['IDARTICULO']}"
        nota = normalizar(r["OBSERVA"])
        if nota:
            notas.append({"codigo": barcode[:40], "descripcion": desc[:120], "nota": nota})
    con.close()

    doc = {
        "origen": "StockFácil ARTICULO.OBSERVA",
        "generado": datetime.now().isoformat(timespec="seconds"),
        "articulos_en_origen": total,
        "con_nota": len(notas),
        "notas": notas,
    }
    with open(salida, "w", encoding="utf-8") as f:
        json.dump(doc, f, ensure_ascii=False, indent=1)
    print(f"Artículos en StockFácil: {total}")
    print(f"Con OBSERVA (nota) no vacío: {len(notas)}")
    print(f"Guardado en {salida}")


# ----------------------------------------------------------------- análisis

def cargar_notas(ruta: str) -> list[dict]:
    with open(ruta, encoding="utf-8") as f:
        doc = json.load(f)
    notas = doc["notas"] if isinstance(doc, dict) else doc
    out = []
    for n in notas:
        nota = normalizar(n.get("nota"))
        if nota and n.get("codigo"):
            out.append({"codigo": str(n["codigo"]), "descripcion": str(n.get("descripcion") or ""), "nota": nota})
    return out


def analizar(sq: sqlite3.Connection, notas: list[dict]) -> dict:
    arts = {}
    for aid, barcode, desc, notes in sq.execute("SELECT id, barcode, description, notes FROM articles"):
        arts[barcode] = (aid, desc or "", notes or "")
    r = {"completar": [], "agregar": [], "sin_cambio": [], "no_encontrados": [], "descripcion_distinta": []}
    for n in notas:
        a = arts.get(n["codigo"])
        if a is None:
            r["no_encontrados"].append(n)
            continue
        aid, desc, notes = a
        if n["descripcion"].strip().upper() != desc.strip().upper():
            r["descripcion_distinta"].append({**n, "descripcion_actual": desc})
        if not notes.strip():
            r["completar"].append({**n, "id": aid, "antes": notes, "despues": n["nota"]})
        elif contiene_bloque(notes, n["nota"]):
            r["sin_cambio"].append({**n, "id": aid})
        else:
            r["agregar"].append({**n, "id": aid, "antes": notes, "despues": notes.rstrip() + "\n" + n["nota"]})
    return r


def texto_informe(titulo: str, db: str, notas_ruta: str, r: dict, extra: list[str]) -> str:
    L = [titulo, "=" * len(titulo), f"Base:  {db}", f"Notas: {notas_ruta}",
         f"Fecha: {datetime.now().strftime('%d/%m/%Y %H:%M')}", "",
         f"Notas en el origen ........................ {sum(len(r[k]) for k in ('completar', 'agregar', 'sin_cambio', 'no_encontrados'))}",
         f"  Artículos con la casilla vacía → se completa .. {len(r['completar'])}",
         f"  Con otro texto → se agrega al final .......... {len(r['agregar'])}",
         f"  Ya tenían la nota → sin cambio ............... {len(r['sin_cambio'])}",
         f"  Código no encontrado en StockFlow ............ {len(r['no_encontrados'])}",
         f"  (Coinciden por código, descripción distinta: {len(r['descripcion_distinta'])})", ""]
    L += extra
    if r["no_encontrados"]:
        L += ["", "NO ENCONTRADOS (código | descripción en StockFácil | nota):"]
        L += [f"  {n['codigo']} | {n['descripcion']} | {n['nota']}" for n in r["no_encontrados"]]
    if r["agregar"]:
        L += ["", "AGREGADOS AL FINAL (código | lo que había | lo que queda):"]
        L += [f"  {n['codigo']} | {n['antes']!r} | {n['despues']!r}" for n in r["agregar"]]
    if r["descripcion_distinta"]:
        L += ["", "DESCRIPCIÓN DISTINTA (código | StockFácil | StockFlow hoy):"]
        L += [f"  {n['codigo']} | {n['descripcion']} | {n['descripcion_actual']}" for n in r["descripcion_distinta"]]
    if r["completar"]:
        L += ["", "COMPLETADOS (código | descripción | nota):"]
        L += [f"  {n['codigo']} | {n['descripcion']} | {n['nota']}" for n in r["completar"]]
    return "\n".join(L) + "\n"


def correr(db: str, notas_ruta: str, aplicar: bool, carpeta_informe: str | None) -> None:
    if not os.path.isfile(db):
        sys.exit(f"No existe la base: {db}")
    notas = cargar_notas(notas_ruta)
    carpeta_informe = carpeta_informe or os.path.dirname(os.path.abspath(notas_ruta))
    os.makedirs(carpeta_informe, exist_ok=True)

    sq = sqlite3.connect(db)
    try:
        if not sq.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='articles'").fetchone():
            sys.exit("Esa base no es de StockFlow (no tiene la tabla articles).")
        r = analizar(sq, notas)
        cambios = r["completar"] + r["agregar"]
        extra: list[str] = []

        if not aplicar:
            titulo = "SIMULACIÓN — no se escribió nada"
        elif not cambios:
            titulo = "APLICAR — no había nada para escribir (ya estaba hecho)"
        else:
            # Respaldo consistente (API de backup: vale con WAL abierto).
            carpeta_bk = os.path.join(os.path.dirname(os.path.abspath(db)), "backups")
            os.makedirs(carpeta_bk, exist_ok=True)
            respaldo = os.path.join(carpeta_bk, f"stockflow-antes-notas-{ahora_txt()}.db")
            bk = sqlite3.connect(respaldo)
            with bk:
                sq.backup(bk)
            bk.close()
            extra.append(f"Respaldo: {respaldo}")

            sq.isolation_level = None
            sq.execute("BEGIN IMMEDIATE")
            try:
                for c in cambios:
                    cur = sq.execute(
                        "UPDATE articles SET notes=? WHERE id=? AND COALESCE(notes,'')=?",
                        (c["despues"], c["id"], c["antes"]))
                    if cur.rowcount != 1:
                        raise RuntimeError(f"el artículo {c['codigo']} cambió mientras se corría; nada se escribió")
                sq.execute(
                    "INSERT INTO audit_log (id, created_at, user_id, username, channel, area, description) "
                    "VALUES (?,?,?,?,?,?,?)",
                    (str(uuid.uuid4()), int(datetime.now().timestamp() * 1000), None, "soporte",
                     "articles:completarNotas", "Artículos",
                     f"Corrección de datos: notas de StockFácil (OBSERVA) cargadas en {len(cambios)} artículos "
                     f"({len(r['completar'])} completados, {len(r['agregar'])} agregadas al final, "
                     f"{len(r['sin_cambio'])} ya estaban, {len(r['no_encontrados'])} sin encontrar)"))
                sq.execute("COMMIT")
            except Exception:
                sq.execute("ROLLBACK")
                raise
            # Verificación releyendo la base: cada nota tiene que estar.
            r2 = analizar(sq, notas)
            ok = len(r2["sin_cambio"]) == len(r["sin_cambio"]) + len(cambios) and not r2["completar"] and not r2["agregar"]
            extra.append(f"Verificación releyendo la base: {'OK' if ok else 'FALLÓ'} — "
                         f"{len(r2['sin_cambio'])} artículos con su nota, {len(r2['no_encontrados'])} sin encontrar")
            titulo = "APLICADO" if ok else "APLICADO — PERO LA VERIFICACIÓN FALLÓ"
    finally:
        sq.close()

    informe = texto_informe(titulo, db, notas_ruta, r, extra)
    ruta_inf = os.path.join(carpeta_informe, f"informe-notas-{'aplicado' if aplicar else 'simulacion'}-{ahora_txt()}.txt")
    with open(ruta_inf, "w", encoding="utf-8") as f:
        f.write(informe)
    print(informe.split("\nNO ENCONTRADOS")[0].split("\nAGREGADOS")[0].split("\nDESCRIPCIÓN")[0].split("\nCOMPLETADOS")[0])
    print(f"Informe completo: {ruta_inf}")


# ------------------------------------------------------------------- paquete

BAT = r"""@echo off
setlocal
chcp 65001 >nul
title StockFlow - Completar notas de articulos (__MODO__)
cd /d "%~dp0"

rem Ruta del programa (instalacion por usuario o para todos los usuarios)
set "EXE=%LOCALAPPDATA%\Programs\StockFlow\StockFlow.exe"
if not exist "%EXE%" set "EXE=%ProgramFiles%\StockFlow\StockFlow.exe"
rem Ruta de la base (la misma que muestra Configuracion -> "Ruta de la base")
set "DB=%APPDATA%\@stockflow\desktop\stockflow.db"
if exist "%~dp0rutas.bat" call "%~dp0rutas.bat"

if not exist "%EXE%" (
  echo No se encontro StockFlow.exe. Edite rutas.bat con la ruta correcta.
  pause
  exit /b 1
)
if not exist "%DB%" (
  echo No se encontro la base stockflow.db. Edite rutas.bat con la ruta correcta.
  pause
  exit /b 1
)
__CONTROL_ABIERTO__
set ELECTRON_RUN_AS_NODE=1
rem "%~dp0." y no "%~dp0": la barra final escaparia la comilla de cierre.
"%EXE%" "%~dp0completar-notas.js" "%DB%" "%~dp0__JSON__" __FLAG__ --informe "%~dp0."
echo.
pause
"""

CONTROL_ABIERTO = r"""tasklist /FI "IMAGENAME eq StockFlow.exe" 2>nul | find /I "StockFlow.exe" >nul
if not errorlevel 1 (
  echo StockFlow esta abierto en esta PC. Cierrelo en TODAS las PC y vuelva a ejecutar.
  pause
  exit /b 1
)
"""

RUTAS = r"""@echo off
rem Solo si las rutas de fabrica no sirven: quite el "rem" y corrija.
rem set "EXE=C:\Program Files\StockFlow\StockFlow.exe"
rem set "DB=C:\Users\USUARIO\AppData\Roaming\@stockflow\desktop\stockflow.db"
"""

LEEME = """\ufeffCOMPLETAR LAS NOTAS DE LOS ARTÍCULOS — {comercio}
{raya}

Qué corrige
-----------
En la migración desde StockFácil no se trasladó el contenido de la casilla
«Observaciones» de cada artículo (donde figuraban, entre otras cosas, los
costos en dólares). Este paquete carga ese texto en la casilla «Notas» de los
mismos artículos en StockFlow. Se identifican por su código.

Qué NO hace
-----------
- No modifica precios, stock, descripciones ni ningún otro dato.
- No borra ni pisa notas que se hayan escrito después de la migración: si un
  artículo ya tiene algo en «Notas», el texto de StockFácil se agrega debajo.
- No instala nada: usa el propio programa StockFlow ya instalado.
- Correrlo dos veces no duplica nada.

Contenido de la carpeta
-----------------------
  1-SIMULAR.bat        Muestra qué haría, sin escribir nada. Se puede correr
                       con StockFlow abierto.
  2-APLICAR.bat        Hace el respaldo, carga las notas y deja el informe.
                       Exige StockFlow cerrado en todas las PC.
  completar-notas.js   El programa de la corrección.
  {json}
                       Las notas a cargar ({cantidad} artículos).
  rutas.bat            Sólo si StockFlow o la base están en una ruta distinta
                       de la habitual.

Pasos (en la PC SERVIDOR, la que tiene la base)
-----------------------------------------------
1. Copiar esta carpeta completa a la PC servidor (por ejemplo al Escritorio).
2. Ejecutar 1-SIMULAR.bat y leer el resumen: cuántos artículos se completan,
   cuántos no se encuentran. Si algo llama la atención, consultar antes de
   seguir.
3. Cerrar StockFlow en TODAS las PC del local (servidor y terminales).
4. Ejecutar 2-APLICAR.bat. El programa:
     a) guarda un respaldo de la base en la carpeta «backups», junto a la base
        (stockflow-antes-notas-FECHA.db);
     b) carga las notas en una sola operación (si algo falla, no cambia nada);
     c) vuelve a leer la base para verificar y escribe el informe
        informe-notas-aplicado-FECHA.txt en esta misma carpeta.
5. Abrir StockFlow y verificar un artículo conocido: Artículos → abrir la
   ficha → casilla «Notas». Las terminales lo ven en el momento, sin hacer
   nada más.

Si hiciera falta volver atrás
-----------------------------
Con StockFlow cerrado, copiar el respaldo stockflow-antes-notas-FECHA.db
sobre stockflow.db (misma carpeta), borrar stockflow.db-wal y stockflow.db-shm
si existen, y abrir StockFlow.

Soporte: Bruno Pasquetta — BPSG Sistemas
"""


def paquete(notas_ruta: str, salida: str, comercio: str) -> None:
    notas = cargar_notas(notas_ruta)
    os.makedirs(salida, exist_ok=True)
    slug = re.sub(r"[^a-z0-9]+", "-", comercio.lower()).strip("-") or "cliente"
    json_nombre = f"notas-{slug}.json"
    shutil.copyfile(notas_ruta, os.path.join(salida, json_nombre))
    shutil.copyfile(os.path.join(AQUI, "completar-notas.js"), os.path.join(salida, "completar-notas.js"))

    def bat(nombre: str, modo: str, flag: str, control: str) -> None:
        cuerpo = (BAT.replace("__MODO__", modo).replace("__JSON__", json_nombre)
                  .replace("__FLAG__", flag).replace("__CONTROL_ABIERTO__", control))
        with open(os.path.join(salida, nombre), "w", encoding="ascii", newline="\r\n") as f:
            f.write(cuerpo)

    bat("1-SIMULAR.bat", "simulacion", "--simular", "")
    bat("2-APLICAR.bat", "aplicar", "--aplicar", CONTROL_ABIERTO)
    with open(os.path.join(salida, "rutas.bat"), "w", encoding="ascii", newline="\r\n") as f:
        f.write(RUTAS)
    leeme = LEEME.format(comercio=comercio.upper(), raya="=" * (44 + len(comercio)),
                         json=json_nombre, cantidad=len(notas))
    with open(os.path.join(salida, "LEEME.txt"), "w", encoding="utf-8", newline="\r\n") as f:
        f.write(leeme)
    print(f"Paquete listo en {salida}:")
    for n in sorted(os.listdir(salida)):
        print(f"  {n}")


# ----------------------------------------------------------------------- CLI

if __name__ == "__main__":
    if len(sys.argv) < 2 or sys.argv[1] not in ("exportar", "simular", "aplicar", "paquete"):
        sys.exit(__doc__)
    cmd = sys.argv[1]
    try:
        if cmd == "exportar":
            exportar(sys.argv[2])
        elif cmd in ("simular", "aplicar"):
            carpeta = None
            if "--informe" in sys.argv:
                carpeta = sys.argv[sys.argv.index("--informe") + 1]
            correr(sys.argv[2], sys.argv[3], aplicar=(cmd == "aplicar"), carpeta_informe=carpeta)
        else:
            paquete(sys.argv[2], sys.argv[3], sys.argv[4] if len(sys.argv) > 4 else "el comercio")
    except IndexError:
        sys.exit(__doc__)
