/**
 * ARCA de HOMOLOGACIÓN SIMULADO para las pruebas de facturación (lote y saldo
 * de cuenta corriente). Intercepta el `fetch` de WsfeClient —el XML que de
 * verdad saldría a la red— y contesta como el servicio:
 *  - numera correlativo por punto de venta y tipo (`FECompUltimoAutorizado`),
 *    y rechaza un `CbteDesde` que no sea el último + 1 (error 10016);
 *  - rechaza (Resultado R, observación) los pedidos cuyo documento esté en
 *    `rechazarDoc`: un rechazo NO consume numeración;
 *  - «pierde la respuesta» de los pedidos cuyo documento esté en
 *    `perderRespuestaDoc`: AUTORIZA y numera, pero la conexión se corta antes
 *    de que vuelva el CAE (lo que el servicio llama respuesta perdida);
 *  - `FECompConsultar` devuelve lo autorizado (o 602 si no existe).
 * Guarda cada pedido de CAE ya interpretado para que la prueba revise el XML.
 */
import { WsfeClient } from '../fiscal/WsfeClient';

export interface PedidoCae {
  xml: string;
  ptoVta: number;
  tipo: number;
  nro: number;
  concepto: number;
  docTipo: number;
  docNro: string;
  impTotal: number;
  impNeto: number;
  impIva: number;
  impTotConc: number;
  impOpEx: number;
  alicuotas: { id: number; base: number; importe: number }[];
  /** true si el XML trae fechas de servicio (no deberían ir con concepto 1). */
  traeFechasServicio: boolean;
  resultado: 'A' | 'R' | 'perdida';
}

function tag(xml: string, nombre: string): string | null {
  const m = new RegExp(`<(?:ar:)?${nombre}>([\\s\\S]*?)</(?:ar:)?${nombre}>`).exec(xml);
  return m ? m[1]! : null;
}

function todos(xml: string, nombre: string): string[] {
  const re = new RegExp(`<(?:ar:)?${nombre}>([\\s\\S]*?)</(?:ar:)?${nombre}>`, 'g');
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) out.push(m[1]!);
  return out;
}

const sobre = (cuerpo: string) =>
  `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>${cuerpo}</soap:Body></soap:Envelope>`;

export function crearArcaSimulado(cuit = '20331225577') {
  const ultimos = new Map<string, number>();
  const emitidos = new Map<string, { cae: string; fch: string; total: number; docTipo: number; docNro: string }>();
  const pedidos: PedidoCae[] = [];
  const rechazarDoc = new Set<string>();
  const perderRespuestaDoc = new Set<string>();
  let caeSiguiente = 75_000_000_000_100;
  const clave = (pv: number, tipo: number) => `${pv}:${tipo}`;
  const realFetch = globalThis.fetch;

  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    const body = init?.body ?? '';
    const responder = (cuerpo: string) => ({ text: async () => sobre(cuerpo) }) as Response;

    if (body.includes('FECompUltimoAutorizado')) {
      const pv = Number(tag(body, 'PtoVta'));
      const tipo = Number(tag(body, 'CbteTipo'));
      return responder(
        `<FECompUltimoAutorizadoResponse><FECompUltimoAutorizadoResult><PtoVta>${pv}</PtoVta><CbteTipo>${tipo}</CbteTipo><CbteNro>${ultimos.get(clave(pv, tipo)) ?? 0}</CbteNro></FECompUltimoAutorizadoResult></FECompUltimoAutorizadoResponse>`,
      );
    }

    if (body.includes('FECompConsultar')) {
      const pv = Number(tag(body, 'PtoVta'));
      const tipo = Number(tag(body, 'CbteTipo'));
      const nro = Number(tag(body, 'CbteNro'));
      const e = emitidos.get(`${clave(pv, tipo)}:${nro}`);
      if (!e) {
        return responder(
          '<FECompConsultarResponse><FECompConsultarResult><Errors><Err><Code>602</Code><Msg>No existen datos en nuestros registros para los parametros ingresados.</Msg></Err></Errors></FECompConsultarResult></FECompConsultarResponse>',
        );
      }
      return responder(
        `<FECompConsultarResponse><FECompConsultarResult><ResultGet><CbteFch>${e.fch}</CbteFch><ImpTotal>${e.total.toFixed(2)}</ImpTotal><DocTipo>${e.docTipo}</DocTipo><DocNro>${e.docNro}</DocNro><CodAutorizacion>${e.cae}</CodAutorizacion><FchVto>20261231</FchVto></ResultGet></FECompConsultarResult></FECompConsultarResponse>`,
      );
    }

    if (body.includes('FECAESolicitar')) {
      const pv = Number(tag(body, 'PtoVta'));
      const tipo = Number(tag(body, 'CbteTipo'));
      const nro = Number(tag(body, 'CbteDesde'));
      const docNro = tag(body, 'DocNro') ?? '0';
      const p: PedidoCae = {
        xml: body,
        ptoVta: pv,
        tipo,
        nro,
        concepto: Number(tag(body, 'Concepto')),
        docTipo: Number(tag(body, 'DocTipo')),
        docNro,
        impTotal: Number(tag(body, 'ImpTotal')),
        impNeto: Number(tag(body, 'ImpNeto')),
        impIva: Number(tag(body, 'ImpIVA')),
        impTotConc: Number(tag(body, 'ImpTotConc')),
        impOpEx: Number(tag(body, 'ImpOpEx')),
        alicuotas: todos(body, 'AlicIva').map((a) => ({
          id: Number(tag(a, 'Id')),
          base: Number(tag(a, 'BaseImp')),
          importe: Number(tag(a, 'Importe')),
        })),
        traeFechasServicio: /FchServDesde|FchServHasta|FchVtoPago/.test(body),
        resultado: 'A',
      };
      pedidos.push(p);
      const ultimo = ultimos.get(clave(pv, tipo)) ?? 0;
      if (nro !== ultimo + 1) {
        p.resultado = 'R';
        return responder(
          `<FECAESolicitarResponse><FECAESolicitarResult><Errors><Err><Code>10016</Code><Msg>El numero o fecha del comprobante no se corresponde con el proximo a autorizar. Consultar metodo FECompUltimoAutorizado.</Msg></Err></Errors></FECAESolicitarResult></FECAESolicitarResponse>`,
        );
      }
      if (rechazarDoc.has(docNro)) {
        p.resultado = 'R';
        return responder(
          `<FECAESolicitarResponse><FECAESolicitarResult><FeCabResp><Resultado>R</Resultado></FeCabResp><FeDetResp><FECAEDetResponse><CbteDesde>${nro}</CbteDesde><Resultado>R</Resultado><Observaciones><Obs><Code>10015</Code><Msg>El documento del receptor no se encuentra en los padrones de ARCA (homologación simulada).</Msg></Obs></Observaciones></FECAEDetResponse></FeDetResp></FECAESolicitarResult></FECAESolicitarResponse>`,
        );
      }
      // Autoriza.
      ultimos.set(clave(pv, tipo), nro);
      const cae = String(caeSiguiente++);
      emitidos.set(`${clave(pv, tipo)}:${nro}`, {
        cae,
        fch: tag(body, 'CbteFch') ?? '',
        total: p.impTotal,
        docTipo: p.docTipo,
        docNro,
      });
      if (perderRespuestaDoc.has(docNro)) {
        p.resultado = 'perdida';
        perderRespuestaDoc.delete(docNro);
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
      }
      return responder(
        `<FECAESolicitarResponse><FECAESolicitarResult><FeCabResp><Resultado>A</Resultado></FeCabResp><FeDetResp><FECAEDetResponse><CbteDesde>${nro}</CbteDesde><Resultado>A</Resultado><CAE>${cae}</CAE><CAEFchVto>20261231</CAEFchVto></FECAEDetResponse></FeDetResp></FECAESolicitarResult></FECAESolicitarResponse>`,
      );
    }
    throw new Error(`ARCA simulado: pedido desconocido ${body.slice(0, 120)}`);
  }) as unknown as typeof fetch;

  // WsfeClient REAL (es quien arma el XML), sin pasar por WSAA.
  const client = new WsfeClient('https://wswhomo.afip.gov.ar/wsfev1/service.asmx', {
    token: 'token-de-prueba',
    sign: 'firma-de-prueba',
    cuit,
  });
  const gateway = {
    lastAuthorized: (salePoint: number, voucherCode: number) => client.lastAuthorized(salePoint, voucherCode),
    requestCae: (req: Parameters<typeof client.requestCae>[0]) => client.requestCae(req),
    findVoucher: (salePoint: number, voucherCode: number, number: number) => client.getVoucher(salePoint, voucherCode, number),
    buildQrUrl: () => 'https://www.afip.gob.ar/fe/qr/?p=prueba',
  };

  return {
    gateway,
    pedidos,
    rechazarDoc,
    perderRespuestaDoc,
    ultimo: (pv: number, tipo: number) => ultimos.get(clave(pv, tipo)) ?? 0,
    restaurar: () => {
      globalThis.fetch = realFetch;
    },
  };
}
