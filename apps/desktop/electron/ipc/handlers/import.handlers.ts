/**
 * Handlers IPC para importación masiva de stock (Excel).
 *
 * El archivo llega de dos maneras:
 *  - `import:subirArchivo` con el CONTENIDO (la pantalla lo lee con el
 *    selector del navegador o de la app): queda en una carpeta temporal del
 *    servidor y se lo nombra con `archivoId`. Así funciona igual en la PC
 *    servidor, en una terminal, en el navegador y por el acceso remoto.
 *  - `filePath` (una ruta del disco), sólo para la app instalada en ESTA PC:
 *    llegada por la red sería una ruta de otra máquina, y el servidor no
 *    tiene por qué leer un archivo suyo que le señale un cliente.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { BusinessRuleError, requirePermission } from '@stockflow/core';

import type {
  ImportExecuteResult,
  ImportMapping,
  ImportOptions,
  ImportValidationResult,
} from '../../import/ExcelImportService';
import { bytesDe, extensionDe, TOKEN_DE_LA_RED } from '../../lan/subidas';
import { type HandlerDeps, type HandlerMap, withSession } from '../handler-context';
import type { ImportSubidaDTO } from '../types';

const EXTENSIONES = new Set(['.xlsx', '.xls', '.csv']);
/** Los archivos subidos que nadie terminó de importar se borran pasado este tiempo. */
const VIDA_SUBIDA_MS = 12 * 60 * 60_000;
const FORMATO_ID = /^import-[0-9a-f]{24}\.(xlsx|xls|csv)$/;

function carpetaSubidas(userDataDir: string): string {
  return path.join(userDataDir, 'subidas');
}

/** Borra lo subido hace más de 12 horas (best-effort). */
function limpiarViejas(userDataDir: string): void {
  const dir = carpetaSubidas(userDataDir);
  if (!existsSync(dir)) return;
  const limite = Date.now() - VIDA_SUBIDA_MS;
  for (const n of readdirSync(dir)) {
    if (!FORMATO_ID.test(n)) continue;
    try {
      const p = path.join(dir, n);
      if (statSync(p).mtimeMs < limite) rmSync(p, { force: true });
    } catch {
      /* best-effort */
    }
  }
}

/**
 * Archivo a leer: el subido (`archivoId`, siempre dentro de la carpeta
 * temporal) o, sólo en esta PC, una ruta del disco.
 */
function rutaDelArchivo(deps: HandlerDeps, payload: { filePath?: unknown; archivoId?: unknown }): string {
  if (typeof payload?.archivoId === 'string') {
    if (!FORMATO_ID.test(payload.archivoId)) throw new BusinessRuleError('import_archivo', 'El archivo a importar no es válido.');
    const p = path.join(carpetaSubidas(deps.userDataDir), payload.archivoId);
    if (!existsSync(p)) {
      throw new BusinessRuleError('import_archivo', 'El archivo subido ya no está en el servidor. Vuelva a seleccionarlo.');
    }
    return p;
  }
  const filePath = typeof payload?.filePath === 'string' ? payload.filePath : '';
  if (!filePath) throw new BusinessRuleError('import_archivo', 'Falta el archivo a importar.');
  if (deps.sessionStore.getSession()?.token === TOKEN_DE_LA_RED) {
    throw new BusinessRuleError('import_archivo', 'Desde otra PC el archivo se envía con «Seleccionar archivo». Actualice la pantalla y vuelva a elegirlo.');
  }
  return filePath;
}

export function buildImportHandlers(deps: HandlerDeps): HandlerMap {
  return {
    'import:parse-file': withSession(
      deps,
      async (payload: { filePath?: string; archivoId?: string }, ctx): Promise<{
        sheets: string[];
        preview: Array<Record<string, unknown>>;
        headers: string[];
        totalRows: number;
      }> => {
        requirePermission(ctx.currentUser, 'import_data');
        return deps.importService.parseFile(rutaDelArchivo(deps, payload));
      },
    ),
    /**
     * Recibe el Excel/CSV, lo guarda en la carpeta temporal del servidor y
     * devuelve lo mismo que `import:parse-file` más el `archivoId` con que se
     * lo nombra en los pasos siguientes.
     */
    'import:subirArchivo': withSession(
      deps,
      async (payload: { archivo?: unknown }, ctx): Promise<ImportSubidaDTO> => {
        requirePermission(ctx.currentUser, 'import_data');
        const archivo = bytesDe(payload?.archivo);
        if (!archivo || archivo.datos.length === 0) throw new BusinessRuleError('import_archivo', 'No llegó el archivo a importar.');
        const ext = extensionDe(archivo.nombre);
        if (!EXTENSIONES.has(ext)) throw new BusinessRuleError('import_archivo', 'Formato no soportado. Use un archivo .xlsx, .xls o .csv.');
        limpiarViejas(deps.userDataDir);
        const dir = carpetaSubidas(deps.userDataDir);
        mkdirSync(dir, { recursive: true });
        const archivoId = `import-${randomBytes(12).toString('hex')}${ext}`;
        const destino = path.join(dir, archivoId);
        writeFileSync(destino, archivo.datos);
        try {
          const leido = await deps.importService.parseFile(destino);
          return { archivoId, nombre: archivo.nombre, ...leido };
        } catch (e) {
          rmSync(destino, { force: true });
          throw e;
        }
      },
    ),
    'import:validate': withSession(
      deps,
      async (
        payload: { filePath?: string; archivoId?: string; mapping: ImportMapping },
        ctx,
      ): Promise<ImportValidationResult> => {
        requirePermission(ctx.currentUser, 'import_data');
        return deps.importService.validate(rutaDelArchivo(deps, payload), payload.mapping, ctx.repos);
      },
    ),
    'import:execute': withSession(
      deps,
      async (
        payload: { filePath?: string; archivoId?: string; mapping: ImportMapping; options: ImportOptions },
        ctx,
      ): Promise<ImportExecuteResult> => {
        requirePermission(ctx.currentUser, 'import_data');
        const ruta = rutaDelArchivo(deps, payload);
        const r = await deps.importService.execute(
          ruta,
          payload.mapping,
          payload.options,
          ctx.repos,
          (done, total) => deps.emit('import:progress', { done, total }),
        );
        // Lo subido ya no hace falta: se borra (una ruta del disco de esta PC, nunca).
        if (typeof payload?.archivoId === 'string') rmSync(ruta, { force: true });
        return r;
      },
    ),
  };
}
