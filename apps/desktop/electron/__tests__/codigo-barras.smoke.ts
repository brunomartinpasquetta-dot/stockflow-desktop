/**
 * CÓDIGO DE BARRAS DEL COMPROBANTE en la factura A4 (RG 1702, 1.19.0).
 *   pnpm --filter @stockflow/desktop test:codigo-barras
 *
 * Fuente: RG AFIP 1702/2004, art. 1° y Anexo I
 * (https://www.argentina.gob.ar/normativa/nacional/norma-96629/texto):
 * Interleaved 2 of 5, dígito verificador módulo 10 (ejemplo oficial
 * 01234567890 → 5), números impresos debajo, módulo ≥ 0,191 mm, densidad
 * ≤ 7,1 caracteres por cm.
 *
 *  1. Dígito verificador: el ejemplo de la norma y casos calculados aparte.
 *  2. Los 42 dígitos: CUIT 11 + tipo 3 + punto de venta 5 + CAE 14 + vto 8 + DV.
 *  3. Datos incompletos → no hay código (nunca uno con datos inventados).
 *  4. El QR de ARCA se lee de vuelta (también con «+» en el base64).
 *  5. Entrelazado: se lee de vuelta cada par 00..99; medidas dentro de la norma.
 *  6. El PDF ARCHIVADO trae el código: se leen las barras del PDF y dan los
 *     mismos 42 dígitos, y los números van impresos debajo.
 *
 * Datos inventados (el repo es público).
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildQrUrl } from '@stockflow/shared';

import {
  anchosI2de5,
  armarCodigoBarrasComprobante,
  codigoFacturaPorLetra,
  datosDelQrArca,
  digitoVerificadorRG1702,
  leerI2de5,
} from '../../src/lib/codigoBarrasComprobante';
import { archivarFacturaPdf, type DatosFactura } from '../fiscal/archivoFacturas';

let fallas = 0;
function check(ok: boolean, que: string, detalle = ''): void {
  if (!ok) fallas++;
  console.log(`${ok ? '✅' : '❌'} ${que}${!ok && detalle ? `  → ${detalle}` : ''}`);
}

/** Medianoche LOCAL de un día, como guarda el sistema el vencimiento del CAE. */
const dia = (a: number, m: number, d: number) => new Date(a, m - 1, d).getTime();

const dir = mkdtempSync(join(tmpdir(), 'stockflow-barras-'));

try {
  console.log('\n[1] Dígito verificador (RG 1702, Anexo I)');
  check(digitoVerificadorRG1702('01234567890') === 5, 'ejemplo de la norma: 01234567890 → 5');
  // Calculados aparte (otra implementación, en Python) para no probar el código contra sí mismo.
  check(digitoVerificadorRG1702('20331225577001000047500000000050120261105') === 9, 'Factura A, PV 4 → 9');
  check(digitoVerificadorRG1702('30712345671006000128612345678901220270228') === 7, 'Factura B, PV 12 → 7');
  check(digitoVerificadorRG1702('0000000000') === 0, 'todo ceros → 0 (no 10)');
  let lanzo = false;
  try {
    digitoVerificadorRG1702('12a4');
  } catch {
    lanzo = true;
  }
  check(lanzo, 'sólo números');

  console.log('\n[2] Los 42 dígitos');
  const codA = armarCodigoBarrasComprobante({
    cuit: '20-33122557-7',
    tipoComprobante: 1,
    puntoDeVenta: 4,
    cae: '75000000000501',
    vencimientoCae: dia(2026, 11, 5),
  });
  check(codA === '20331225577001000047500000000050120261105' + '9','CUIT con guiones, tipo 001, PV 00004, vto AAAAMMDD, DV 9', String(codA));
  check(codA?.length === 42, '42 dígitos (par: lo pide el entrelazado)', String(codA?.length));
  const codB = armarCodigoBarrasComprobante({
    cuit: 30712345671,
    tipoComprobante: 6,
    puntoDeVenta: 12,
    cae: '86123456789012',
    vencimientoCae: '20270228',
  });
  check(codB === '307123456710060001286123456789012202702287', 'vencimiento como lo manda ARCA (AAAAMMDD)', String(codB));
  const codFce = armarCodigoBarrasComprobante({
    cuit: '20331225577',
    tipoComprobante: 201,
    puntoDeVenta: 99998,
    cae: '75000000000501',
    vencimientoCae: '20261105',
  });
  check(codFce?.slice(11, 19) === '20199998', 'tipo de 3 dígitos (201) y punto de venta de 5 (99998)', String(codFce));
  check(codigoFacturaPorLetra('A') === 1 && codigoFacturaPorLetra('B') === 6 && codigoFacturaPorLetra('C') === 11, 'factura por letra: A=1, B=6, C=11');

  console.log('\n[3] Datos incompletos → sin código');
  const base = { cuit: '20331225577', tipoComprobante: 1, puntoDeVenta: 4, cae: '75000000000501', vencimientoCae: '20261105' };
  check(armarCodigoBarrasComprobante({ ...base, cuit: '2033122557' }) === null, 'CUIT de 10 dígitos');
  check(armarCodigoBarrasComprobante({ ...base, cuit: null }) === null, 'sin CUIT (Mi Empresa vacío)');
  check(armarCodigoBarrasComprobante({ ...base, cae: '7500000000050' }) === null, 'CAE de 13 dígitos');
  check(armarCodigoBarrasComprobante({ ...base, vencimientoCae: null }) === null, 'sin vencimiento');
  check(armarCodigoBarrasComprobante({ ...base, puntoDeVenta: 0 }) === null, 'punto de venta 0');
  check(armarCodigoBarrasComprobante({ ...base, tipoComprobante: null }) === null, 'sin tipo de comprobante');

  console.log('\n[4] Datos del QR de ARCA');
  const qr = buildQrUrl({
    cuit: '20331225577',
    ptoVta: 4,
    tipoCmp: 1,
    nroCmp: 1,
    importe: 12345.67,
    tipoDocRec: 80,
    nroDocRec: '30712345671',
    codAut: '75000000000501',
    fecha: '20261026',
  });
  const leido = datosDelQrArca(qr);
  check(leido?.cuit === 20331225577 && leido.ptoVta === 4 && leido.tipoCmp === 1 && String(leido.codAut) === '75000000000501', 'cuit, punto de venta, tipo y CAE del QR', JSON.stringify(leido));
  // Un base64 con «+»: URLSearchParams lo leería como espacio.
  let conMas = '';
  for (let i = 0; i < 5000 && !conMas.includes('+'); i++) {
    const payload = { ver: 1, fecha: '2026-10-26', cuit: 20331225577, ptoVta: 4, tipoCmp: 6, nroCmp: i, importe: 999.99, moneda: 'PES', ctz: 1, tipoDocRec: 99, nroDocRec: 0, tipoCodAut: 'E', codAut: 75000000000501, obs: '~'.repeat(i % 7) };
    conMas = `https://www.afip.gob.ar/fe/qr/?p=${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')}`;
  }
  check(conMas.includes('+') && datosDelQrArca(conMas)?.tipoCmp === 6, 'QR con «+» en el base64 se lee bien', conMas.slice(-30));
  check(datosDelQrArca('https://www.afip.gob.ar/fe/qr/?p=no-es-base64') === null && datosDelQrArca(null) === null, 'QR ilegible → null (no rompe la impresión)');

  console.log('\n[5] Entrelazado 2 de 5');
  let paresOk = 0;
  for (let i = 0; i < 100; i++) {
    const par = String(i).padStart(2, '0');
    if (leerI2de5(anchosI2de5(par)) === par) paresOk++;
  }
  check(paresOk === 100, 'los 100 pares 00..99 se leen de vuelta', `${paresOk}/100`);
  const anchos = anchosI2de5(codA!);
  check(leerI2de5(anchos) === codA, 'el código de 42 dígitos se lee de vuelta');
  const modulos = anchos.reduce((a, b) => a + b, 0);
  check(modulos === 387, '387 módulos (inicio 4 + 21 pares × 18 + fin 5)', String(modulos));
  const anchoCm = (modulos * 0.25) / 10;
  check(42 / anchoCm <= 7.1, `densidad ${(42 / anchoCm).toFixed(2)} caracteres por cm (máximo 7,1)`);
  check(0.25 >= 0.191, 'módulo 0,25 mm (mínimo 0,191 mm)');
  let impar = false;
  try {
    anchosI2de5('123');
  } catch {
    impar = true;
  }
  check(impar, 'cantidad impar de dígitos → error (no se dibuja un código ilegible)');

  console.log('\n[6] PDF archivado con el código');
  const datos: DatosFactura = {
    comercio: { nombre: 'Almacén de Prueba', cuit: '20331225577', domicilio: 'San Martín 1234', condicionIva: 'IVA Responsable Inscripto' },
    cliente: { nombre: 'DISTRIBUIDORA DEL LITORAL SRL', documento: 'CUIT: 30712345671', condicionIva: 'IVA Responsable Inscripto' },
    comprobante: {
      etiqueta: 'Factura A',
      letra: 'A',
      puntoVenta: 4,
      numero: 1,
      fecha: dia(2026, 10, 26),
      cae: '75000000000501',
      vencimientoCae: dia(2026, 11, 5),
    },
    lineas: [
      { descripcion: 'YERBA MATE 1 KG', cantidad: '10', precioUnitario: '4720.50', total: '47205.00', codigo: '10', alicuota: '21.00' },
      { descripcion: 'HELADERA NO FROST 400 L', cantidad: '1', precioUnitario: '1250000.00', total: '1250000.00', codigo: '7791234567890', alicuota: '21.00' },
    ],
    totales: { neto: '1072070.25', iva: '225134.75', total: '1297205.00' },
    condicionVenta: 'Cuenta corriente',
    alicuotas: [{ tasa: '21.00', base: '1072070.25', importe: '225134.75' }],
    qrDataUrl: null,
  };
  const ruta = archivarFacturaPdf(dir, datos);
  check(ruta != null, 'el PDF se archiva', String(ruta));
  const pdf = readFileSync(ruta!, 'latin1');
  // Rectángulos rellenos del PDF: «x y w h re» seguidos de «f». Las barras
  // miden 11 mm de alto (31,18 pt).
  const rects = [...pdf.matchAll(/(-?[\d.]+) (-?[\d.]+) (-?[\d.]+) (-?[\d.]+) re\s*\n?f/g)]
    .map((m) => ({ x: Number(m[1]), w: Number(m[3]), h: Math.abs(Number(m[4])) }))
    .filter((r) => Math.abs(r.h - (11 * 72) / 25.4) < 0.2)
    .sort((a, b) => a.x - b.x);
  const moduloPt = (0.25 * 72) / 25.4;
  const corridas: number[] = [];
  for (let i = 0; i < rects.length; i++) {
    corridas.push(Math.round(rects[i]!.w / moduloPt));
    if (i < rects.length - 1) corridas.push(Math.round((rects[i + 1]!.x - (rects[i]!.x + rects[i]!.w)) / moduloPt));
  }
  const esperado = armarCodigoBarrasComprobante({ cuit: '20331225577', tipoComprobante: 1, puntoDeVenta: 4, cae: '75000000000501', vencimientoCae: dia(2026, 11, 5) });
  check(rects.length === 2 + 21 * 5 + 2, `barras dibujadas: ${rects.length} (inicio 2 + 21 pares × 5 + fin 2)`);
  check(leerI2de5(corridas) === esperado, 'las barras del PDF se leen como el código esperado', `${leerI2de5(corridas)} vs ${esperado}`);
  check(pdf.includes(`(${esperado})`), 'los 42 números van impresos debajo del código');

  // Factura B sin tipo explícito: sale de la letra (006).
  const rutaB = archivarFacturaPdf(dir, { ...datos, comprobante: { ...datos.comprobante, etiqueta: 'Factura B', letra: 'B', numero: 2 } });
  const pdfB = readFileSync(rutaB!, 'latin1');
  const esperadoB = armarCodigoBarrasComprobante({ cuit: '20331225577', tipoComprobante: 6, puntoDeVenta: 4, cae: '75000000000501', vencimientoCae: dia(2026, 11, 5) });
  check(pdfB.includes(`(${esperadoB})`), 'Factura B: tipo 006 tomado de la letra', String(esperadoB));
  // Sin CUIT en el comercio no se inventa nada: el PDF sale igual, sin código.
  const rutaSin = archivarFacturaPdf(dir, { ...datos, comercio: { ...datos.comercio, cuit: null }, comprobante: { ...datos.comprobante, numero: 3 } });
  const pdfSin = readFileSync(rutaSin!, 'latin1');
  check(rutaSin != null && !/\(\d{42}\)/.test(pdfSin) && pdfSin.includes('75000000000501'), 'sin CUIT: el PDF sale con su CAE y sin código de barras');
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(fallas === 0 ? '\nTODO OK' : `\n${fallas} FALLA(S)`);
process.exit(fallas === 0 ? 0 : 1);
