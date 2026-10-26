import fs from 'node:fs';
import path from 'node:path';

import { BusinessRuleError, requirePermission } from '@stockflow/core';
import type { NewArticle, Repositories } from '@stockflow/db';

import { bytesDe, extensionDeImagen, TOKEN_DE_LA_RED } from '../../lan/subidas';
import { type HandlerDeps, type HandlerMap, withSession } from '../handler-context';
import type { ArticleDTO, EstadoFotoCelularDTO, FotoCelularDTO } from '../types';

const ALLOWED_IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp'] as const;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024; // 2MB

function imagesDir(userDataDir: string): string {
  return path.join(userDataDir, 'article-images');
}

/**
 * Ruta absoluta de la imagen de un artículo, o null si apunta fuera de
 * `article-images/`. Es el ÚNICO lugar del disco que este módulo lee o borra:
 * un `imagePath` que señale otra cosa (la clave privada de ARCA, la base) se
 * trata como "sin imagen", venga de donde venga. Las rutas guardadas son
 * relativas al userData (`article-images/<id>.<ext>`); una absoluta también
 * tiene que caer adentro.
 */
function rutaDeImagen(userDataDir: string, imagePath: string): string | null {
  const dir = path.resolve(imagesDir(userDataDir));
  const abs = path.resolve(path.isAbsolute(imagePath) ? imagePath : path.join(userDataDir, imagePath));
  return abs.startsWith(dir + path.sep) ? abs : null;
}

/**
 * Lo que el cliente puede mandar en alta/edición nunca incluye `imagePath`:
 * esa columna la escribe sólo `articles:uploadImage` / `removeImage`, que son
 * los que garantizan que apunte adentro de la carpeta de imágenes.
 */
function sinImagePath<T extends object>(data: T): Omit<T, 'imagePath'> {
  if (!data || typeof data !== 'object' || !('imagePath' in data)) return data;
  const { imagePath: _ignorado, ...resto } = data as T & { imagePath?: unknown };
  void _ignorado;
  return resto;
}

function mimeFromExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.png':
      return 'image/png';
    case '.webp':
      return 'image/webp';
    default:
      return 'application/octet-stream';
  }
}

/**
 * Guarda la imagen de un artículo a partir de su CONTENIDO (lo usan la ficha,
 * por IPC o por `/lan/subir`, y la foto que manda el celular). El formato se
 * decide por los primeros bytes, no por el nombre: un archivo que no es JPG,
 * PNG ni WEBP no entra aunque se llame «foto.jpg». Queda en
 * `article-images/<id>.<ext>` (relativo al userData, como siempre) y, si había
 * otra con distinta extensión, se borra.
 */
export async function guardarImagenArticulo(
  userDataDir: string,
  repos: Pick<Repositories, 'articles'>,
  articleId: string,
  datos: Buffer,
): Promise<{ imagePath: string }> {
  const article = await repos.articles.findById(articleId);
  if (!article) throw new BusinessRuleError('article_not_found', 'El artículo no existe');
  const ext = extensionDeImagen(datos);
  if (!ext) throw new BusinessRuleError('invalid_image_extension', 'El archivo no es una imagen JPG, PNG o WEBP.');
  if (datos.length > MAX_IMAGE_BYTES) {
    throw new BusinessRuleError('image_too_large', `La imagen excede 2MB (${(datos.length / 1024 / 1024).toFixed(2)}MB)`);
  }
  const dir = imagesDir(userDataDir);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const destAbs = path.join(dir, `${articleId}${ext}`);
  if (article.imagePath) {
    const prevAbs = rutaDeImagen(userDataDir, article.imagePath);
    if (prevAbs && fs.existsSync(prevAbs) && prevAbs !== destAbs) {
      try { fs.unlinkSync(prevAbs); } catch { /* ignore */ }
    }
  }
  // Primero a un temporal y después el cambio de nombre: si se corta a mitad
  // de camino no queda una imagen rota con el nombre bueno.
  const tmp = `${destAbs}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, datos);
  fs.renameSync(tmp, destAbs);
  const relPath = path.join('article-images', `${articleId}${ext}`);
  await repos.articles.update(articleId, { imagePath: relPath });
  return { imagePath: relPath };
}

export function buildArticlesHandlers(deps: HandlerDeps): HandlerMap {
  return {
    'articles:list': withSession(deps, (_payload, ctx): Promise<ArticleDTO[]> => {
      requirePermission(ctx.currentUser, 'view_articles');
      return ctx.repos.articles.findAll();
    }),
    'articles:get': withSession(deps, (payload: { id: string }, ctx): Promise<ArticleDTO | null> => {
      requirePermission(ctx.currentUser, 'view_articles');
      return ctx.repos.articles.findById(payload.id);
    }),
    'articles:create': withSession(deps, (payload: NewArticle, ctx): Promise<ArticleDTO> => {
      requirePermission(ctx.currentUser, 'manage_articles');
      return ctx.repos.articles.create(sinImagePath(payload) as NewArticle);
    }),
    'articles:update': withSession(
      deps,
      async (payload: { id: string; data: Partial<NewArticle> }, ctx): Promise<ArticleDTO> => {
        requirePermission(ctx.currentUser, 'manage_articles');
        const data = sinImagePath(payload.data ?? {});
        // Si sólo venía imagePath, no queda nada que escribir: el UPDATE vacío
        // revienta en drizzle y acá no cambió nada.
        if (Object.keys(data).length === 0) {
          const actual = await ctx.repos.articles.findById(payload.id);
          if (!actual) throw new BusinessRuleError('article_not_found', 'El artículo no existe');
          return actual;
        }
        return ctx.repos.articles.update(payload.id, data);
      },
    ),
    /**
     * Carga la utilidad de TODOS los artículos a partir de sus precios de hoy.
     * Un comercio migrado desde otro sistema entra con precios pero sin
     * utilidad, y el modo "por margen" de las compras no tiene con qué
     * recalcular: esto lo deja listo de una, sin cargar 600 fichas a mano.
     * Cambia sólo la utilidad, nunca un precio.
     */
    'articles:recalcularMargenes': withSession(
      deps,
      async (
        payload: { soloVacios?: boolean } | undefined,
        ctx,
      ): Promise<{ actualizados: number; sinCosto: number; yaTenian: number }> => {
        requirePermission(ctx.currentUser, 'manage_articles');
        return ctx.repos.articles.recalcularMargenesDesdePrecios({ soloVacios: payload?.soloVacios ?? true });
      },
    ),
    'articles:delete': withSession(
      deps,
      async (payload: { id: string }, ctx): Promise<{ deleted: boolean; dadoDeBaja: boolean }> => {
        requirePermission(ctx.currentUser, 'manage_articles');
        const existing = await ctx.repos.articles.findById(payload.id);
        // Con historial no se borra: queda dado de baja (ver borrarODarDeBaja).
        const resultado = await ctx.repos.articles.borrarODarDeBaja(payload.id);
        // La foto se borra SÓLO si el artículo se borró de verdad. Antes se
        // borraba primero y, si el borrado fallaba, el artículo quedaba sin foto.
        if (resultado === 'borrado') {
          try {
            const abs = existing?.imagePath ? rutaDeImagen(deps.userDataDir, existing.imagePath) : null;
            if (abs && fs.existsSync(abs)) fs.unlinkSync(abs);
          } catch {
            /* best-effort */
          }
        }
        return { deleted: resultado === 'borrado', dadoDeBaja: resultado === 'dado_de_baja' };
      },
    ),
    'articles:findByBarcode': withSession(
      deps,
      (payload: { barcode: string }, ctx): Promise<ArticleDTO | null> => {
        requirePermission(ctx.currentUser, 'view_articles');
        return ctx.repos.articles.findByBarcode(payload.barcode);
      },
    ),
    'articles:searchByText': withSession(
      deps,
      (payload: { query: string }, ctx): Promise<ArticleDTO[]> => {
        requirePermission(ctx.currentUser, 'view_articles');
        return ctx.repos.articles.searchByText(payload.query);
      },
    ),
    'articles:findLowStock': withSession(deps, (_payload, ctx): Promise<ArticleDTO[]> => {
      requirePermission(ctx.currentUser, 'view_articles');
      return ctx.repos.articles.findLowStock();
    }),

    // -------------------------------------------------------- imagen
    /**
     * Imagen del artículo. Lo normal es que llegue el CONTENIDO (`archivo`):
     * así funciona igual en la PC servidor, en una terminal, en el navegador
     * y por el acceso remoto. `sourcePath` (una ruta del disco) queda sólo
     * para la app instalada en ESTA PC: llegada por la red, la ruta es del
     * disco de otra máquina (y no se le deja al cliente señalar archivos del
     * servidor).
     */
    'articles:uploadImage': withSession(
      deps,
      async (
        payload: { articleId: string; sourcePath?: string; archivo?: unknown },
        ctx,
      ): Promise<{ imagePath: string }> => {
        requirePermission(ctx.currentUser, 'manage_articles');
        const articleId = typeof payload?.articleId === 'string' ? payload.articleId : '';
        if (payload?.archivo !== undefined) {
          const archivo = bytesDe(payload.archivo);
          if (!archivo || archivo.datos.length === 0) throw new BusinessRuleError('image_not_found', 'No llegó la imagen.');
          return guardarImagenArticulo(deps.userDataDir, ctx.repos, articleId, archivo.datos);
        }
        const sourcePath = typeof payload?.sourcePath === 'string' ? payload.sourcePath : '';
        if (!sourcePath) throw new BusinessRuleError('image_not_found', 'No llegó la imagen.');
        if (deps.sessionStore.getSession()?.token === TOKEN_DE_LA_RED) {
          throw new BusinessRuleError(
            'image_path_remote',
            'Desde otra PC la imagen se envía como archivo. Actualice la pantalla y vuelva a elegirla.',
          );
        }
        const article = await ctx.repos.articles.findById(articleId);
        if (!article) {
          throw new BusinessRuleError('article_not_found', 'El artículo no existe');
        }
        const ext = path.extname(sourcePath).toLowerCase();
        if (!ALLOWED_IMAGE_EXTENSIONS.includes(ext as (typeof ALLOWED_IMAGE_EXTENSIONS)[number])) {
          throw new BusinessRuleError(
            'invalid_image_extension',
            `Formato no soportado: ${ext}. Solo JPG/PNG/WEBP.`,
          );
        }
        if (!fs.existsSync(sourcePath)) {
          throw new BusinessRuleError('image_not_found', 'El archivo de imagen no existe');
        }
        const stat = fs.statSync(sourcePath);
        if (stat.size > MAX_IMAGE_BYTES) {
          throw new BusinessRuleError(
            'image_too_large',
            `La imagen excede 2MB (${(stat.size / 1024 / 1024).toFixed(2)}MB)`,
          );
        }
        const dir = imagesDir(deps.userDataDir);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        // Si ya había una imagen previa con otra extensión, borrarla.
        if (article.imagePath) {
          const prevAbs = rutaDeImagen(deps.userDataDir, article.imagePath);
          if (prevAbs && fs.existsSync(prevAbs) && prevAbs !== path.join(dir, `${articleId}${ext}`)) {
            try { fs.unlinkSync(prevAbs); } catch { /* ignore */ }
          }
        }
        const destFilename = `${articleId}${ext}`;
        const destAbs = path.join(dir, destFilename);
        fs.copyFileSync(sourcePath, destAbs);
        // Guardar ruta relativa al userDataDir (estable entre máquinas/backups).
        const relPath = path.join('article-images', destFilename);
        await ctx.repos.articles.update(articleId, { imagePath: relPath });
        return { imagePath: relPath };
      },
    ),
    /**
     * Foto del artículo con el CELULAR: crea un enlace de un solo uso (QR) que
     * abre la cámara del teléfono; la foto llega a la ficha abierta (ver
     * electron/facturas/fotoArticulo.ts). Vive en la PC servidor: desde una
     * terminal se le pide a ella.
     */
    'articles:fotoCelular': withSession(
      deps,
      async (payload: { articleId: string }, ctx): Promise<FotoCelularDTO> => {
        requirePermission(ctx.currentUser, 'manage_articles');
        const fotos = deps.fotosArticulo;
        if (!fotos) throw new BusinessRuleError('foto_celular', 'La foto con el celular no está disponible en esta PC.');
        const article = await ctx.repos.articles.findById(typeof payload?.articleId === 'string' ? payload.articleId : '');
        if (!article) throw new BusinessRuleError('article_not_found', 'El artículo no existe');
        const tunel = deps.lanExtras?.tunel?.estado();
        const internet = tunel?.estado === 'conectado' && tunel.direccion ? tunel.direccion.replace(/\/+$/, '') : null;
        try {
          return await fotos.crearSesion({ articleId: article.id, descripcion: article.description, userId: ctx.currentUser.id, internet });
        } catch (e) {
          throw new BusinessRuleError('foto_celular', e instanceof Error ? e.message : 'No se pudo preparar el enlace del celular.');
        }
      },
    ),
    'articles:estadoFotoCelular': withSession(
      deps,
      async (payload: { sesion: string }, ctx): Promise<EstadoFotoCelularDTO> => {
        requirePermission(ctx.currentUser, 'view_articles');
        const fotos = deps.fotosArticulo;
        if (!fotos) return { vigente: false, recibidas: 0, ultima: null };
        return fotos.estado(typeof payload?.sesion === 'string' ? payload.sesion : '');
      },
    ),
    'articles:removeImage': withSession(
      deps,
      async (payload: { articleId: string }, ctx): Promise<{ ok: true }> => {
        requirePermission(ctx.currentUser, 'manage_articles');
        const article = await ctx.repos.articles.findById(payload.articleId);
        if (!article) {
          throw new BusinessRuleError('article_not_found', 'El artículo no existe');
        }
        const abs = article.imagePath ? rutaDeImagen(deps.userDataDir, article.imagePath) : null;
        if (abs) {
          try {
            if (fs.existsSync(abs)) fs.unlinkSync(abs);
          } catch {
            /* ignore */
          }
        }
        await ctx.repos.articles.update(payload.articleId, { imagePath: null });
        return { ok: true };
      },
    ),
    'articles:getImageDataUrl': withSession(
      deps,
      async (
        payload: { articleId: string },
        ctx,
      ): Promise<{ dataUrl: string | null }> => {
        requirePermission(ctx.currentUser, 'view_articles');
        const article = await ctx.repos.articles.findById(payload.articleId);
        if (!article || !article.imagePath) return { dataUrl: null };
        const abs = rutaDeImagen(deps.userDataDir, article.imagePath);
        if (!abs || !fs.existsSync(abs)) return { dataUrl: null };
        const buf = fs.readFileSync(abs);
        const ext = path.extname(abs);
        const mime = mimeFromExt(ext);
        return { dataUrl: `data:${mime};base64,${buf.toString('base64')}` };
      },
    ),
  };
}
