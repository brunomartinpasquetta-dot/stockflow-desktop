/**
 * CERTIFICADO DE ARCA SUBIDO DESDE OTRA PC (terminal, navegador o acceso
 * remoto): la pantalla manda el CONTENIDO del certificado y de su clave
 * privada, y acá se controlan y se guardan en la PC servidor.
 *
 * Reglas (certificados-arca-sobreviven-updates):
 *  - Se guardan FUERA del directorio de instalación, en `{userData}/arca/`,
 *    que ninguna actualización toca, con la clave al lado y con el mismo
 *    nombre terminado en `.key` (así la deriva fiscal.handlers.ts).
 *  - NUNCA se pisa un archivo: cada subida lleva su propio nombre con fecha y
 *    hora. El certificado que estaba en uso sigue en su lugar hasta que el
 *    administrador guarde la configuración con el nuevo.
 *  - Antes de guardar se controla lo mismo que va a necesitar el pedido a
 *    ARCA (WsaaClient lee los dos archivos en PEM con node-forge): que el
 *    certificado se pueda leer, que no esté vencido, que la clave no tenga
 *    contraseña y que la clave sea LA de ese certificado. Un par equivocado
 *    se descubría recién al facturar.
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import forge from 'node-forge';

export class CertificadoInvalido extends Error {}

export interface CertificadoGuardado {
  certPath: string;
  /** Nombre del titular (CN del certificado). */
  titular: string | null;
  /** CUIT que figura en el certificado, si lo trae. */
  cuit: string | null;
  /** Vencimiento (milisegundos). */
  vence: number;
}

/** El certificado en PEM: acepta PEM (.crt/.pem) o binario DER (.cer). */
function certificadoEnPem(datos: Buffer): { pem: string; cert: forge.pki.Certificate } {
  const texto = datos.toString('latin1');
  const bloque = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(texto);
  try {
    if (bloque) {
      const cert = forge.pki.certificateFromPem(bloque[0]);
      return { pem: forge.pki.certificateToPem(cert), cert };
    }
    const cert = forge.pki.certificateFromAsn1(forge.asn1.fromDer(forge.util.createBuffer(texto)));
    return { pem: forge.pki.certificateToPem(cert), cert };
  } catch {
    throw new CertificadoInvalido('El archivo del certificado no se puede leer. Elija el certificado (.crt) que descargó de ARCA.');
  }
}

/** La clave privada en PEM, sin contraseña (RSA). */
function claveEnPem(datos: Buffer): { pem: string; clave: forge.pki.rsa.PrivateKey } {
  const texto = datos.toString('latin1');
  if (/-----BEGIN ENCRYPTED PRIVATE KEY-----/.test(texto) || /Proc-Type:\s*4,ENCRYPTED/i.test(texto)) {
    throw new CertificadoInvalido(
      'La clave privada está protegida con contraseña. StockFlow necesita la clave sin contraseña, la misma con la que se generó el pedido del certificado.',
    );
  }
  const bloque = /-----BEGIN (?:RSA )?PRIVATE KEY-----[\s\S]+?-----END (?:RSA )?PRIVATE KEY-----/.exec(texto);
  if (!bloque) throw new CertificadoInvalido('El archivo de la clave privada no se puede leer. Elija el archivo .key que se generó junto con el pedido del certificado.');
  try {
    const clave = forge.pki.privateKeyFromPem(bloque[0]) as forge.pki.rsa.PrivateKey;
    return { pem: bloque[0].replace(/\r\n/g, '\n') + '\n', clave };
  } catch {
    throw new CertificadoInvalido('El archivo de la clave privada no se puede leer. Elija el archivo .key que se generó junto con el pedido del certificado.');
  }
}

/** Un atributo del titular por su OID (CN = 2.5.4.3; serialNumber = 2.5.4.5, donde ARCA pone «CUIT …»). */
function atributo(cert: forge.pki.Certificate, oid: string): string | null {
  const a = (cert.subject.attributes as { type?: string; value?: unknown }[]).find((x) => x.type === oid);
  return a && typeof a.value === 'string' ? a.value : null;
}

const fecha = (d: Date): string => d.toLocaleDateString('es-AR', { day: '2-digit', month: '2-digit', year: 'numeric' });

/**
 * Controla el par y lo guarda en `{dir}` con un nombre nuevo
 * (`certificado-AAAAMMDD-HHMMSS.crt` + `.key`). Tira `CertificadoInvalido`
 * con un texto para el usuario si algo no corresponde.
 */
export function guardarCertificadoSubido(dir: string, certificado: Buffer, clave: Buffer, ahora = new Date()): CertificadoGuardado {
  const { pem: certPem, cert } = certificadoEnPem(certificado);
  const { pem: clavePem, clave: privada } = claveEnPem(clave);
  const publica = cert.publicKey as forge.pki.rsa.PublicKey;
  if (!publica?.n || !privada?.n || publica.n.compareTo(privada.n) !== 0 || publica.e.compareTo(privada.e) !== 0) {
    throw new CertificadoInvalido('La clave privada no corresponde a este certificado. Elija la clave que se generó junto con el pedido de ESTE certificado.');
  }
  const vence = cert.validity.notAfter;
  if (vence.getTime() < ahora.getTime()) {
    throw new CertificadoInvalido(`El certificado venció el ${fecha(vence)}. Hay que tramitar uno nuevo en ARCA.`);
  }
  mkdirSync(dir, { recursive: true });
  const p2 = (n: number): string => String(n).padStart(2, '0');
  const sello = `${ahora.getFullYear()}${p2(ahora.getMonth() + 1)}${p2(ahora.getDate())}-${p2(ahora.getHours())}${p2(ahora.getMinutes())}${p2(ahora.getSeconds())}`;
  let base = path.join(dir, `certificado-${sello}`);
  for (let i = 2; existsSync(`${base}.crt`) || existsSync(`${base}.key`); i++) base = path.join(dir, `certificado-${sello}-${i}`);
  // `wx`: si por cualquier motivo el archivo existiera, falla en vez de pisarlo.
  writeFileSync(`${base}.crt`, certPem, { encoding: 'utf8', flag: 'wx' });
  writeFileSync(`${base}.key`, clavePem, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  const serie = atributo(cert, '2.5.4.5');
  const cuit = serie ? (/(\d{11})/.exec(serie.replace(/\D/g, ''))?.[1] ?? null) : null;
  return { certPath: `${base}.crt`, titular: atributo(cert, '2.5.4.3'), cuit, vence: vence.getTime() };
}
