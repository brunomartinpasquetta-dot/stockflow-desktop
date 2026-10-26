/**
 * Selector de archivos del NAVEGADOR (`<input type="file">` oculto) con un
 * botón propio. Reemplaza al diálogo nativo de la app (`system.pickFile`),
 * que devuelve una RUTA y por eso no sirve desde una terminal, el navegador
 * ni el acceso remoto: el archivo se lee acá y se manda su contenido.
 *
 * En la app instalada abre el mismo diálogo del sistema; en un celular, con
 * `capture`, abre la cámara directamente.
 */
import { useCallback, useId, type ReactNode } from 'react'

export function SelectorArchivo({
  accept,
  multiple = false,
  capture,
  onElegir,
  children,
  etiqueta,
}: {
  /** Tipos aceptados (`image/*`, `.xlsx,.xls,.csv`, `application/pdf`…). */
  accept: string
  multiple?: boolean
  /** En un celular abre la cámara (trasera con `environment`). */
  capture?: 'environment' | 'user'
  onElegir: (archivos: File[]) => void
  /** Recibe `abrir` para ponerlo en el botón que corresponda. */
  children: (abrir: () => void) => ReactNode
  /** Nombre accesible del campo (lo leen los lectores de pantalla y las pruebas). */
  etiqueta?: string
}) {
  const id = useId()
  // Se abre desde el clic del botón (un gesto del usuario: si no, el navegador no abre el selector).
  const abrir = useCallback(() => (document.getElementById(id) as HTMLInputElement | null)?.click(), [id])
  return (
    <>
      <input
        id={id}
        type="file"
        accept={accept}
        multiple={multiple}
        {...(capture ? { capture } : {})}
        aria-label={etiqueta}
        data-selector-archivo={etiqueta ?? ''}
        className="hidden"
        onChange={(e) => {
          const archivos = Array.from(e.currentTarget.files ?? [])
          // Se limpia para que elegir el MISMO archivo otra vez vuelva a avisar.
          e.currentTarget.value = ''
          if (archivos.length > 0) onElegir(archivos)
        }}
      />
      {children(abrir)}
    </>
  )
}
