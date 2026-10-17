# Modo multi-caja LAN

StockFlow soporta operar con varias cajas en una misma red local (LAN),
todas trabajando contra la misma base de datos.

## Arquitectura

```
        ┌───────────────────────┐
        │   PC SERVIDOR         │
        │   (BD SQLite + web)   │
        │   :7777 (Fastify-lite)│
        └─────────▲─────────────┘
                  │ HTTP /lan/rpc
       ┌──────────┼──────────┐
       │          │          │
   ┌───┴───┐  ┌───┴───┐  ┌───┴───┐
   │CLIENTE│  │CLIENTE│  │CLIENTE│
   │(hard- │  │(hard- │  │(hard- │
   │ ware  │  │ ware  │  │ ware  │
   │ local)│  │ local)│  │ local)│
   └───────┘  └───────┘  └───────┘
```

- **Servidor**: tiene la base de datos. Ejecuta el `LanServer` en el puerto
  7777. Su impresora/balanza siguen siendo locales.
- **Clientes**: no tienen base de datos propia. El renderer rutea todas las
  llamadas IPC de datos (artículos, ventas, clientes, etc.) al servidor por
  HTTP. La impresora/balanza son las de la PC cliente.

## Requisitos de red

- Todas las PCs en la **misma subnet** (ej. `192.168.1.x`).
- La PC servidor con **IP fija** o reservada en el router DHCP.
- Firewall del SO autoriza el **puerto 7777** entrante en la PC servidor.

### Windows

```powershell
# Como administrador
New-NetFirewallRule -DisplayName "StockFlow LAN" -Direction Inbound `
  -Protocol TCP -LocalPort 7777 -Action Allow
```

### macOS

Preferencias del Sistema → Seguridad y Privacidad → Firewall → Opciones →
agregar StockFlow → "Permitir conexiones entrantes".

### Linux (ufw)

```bash
sudo ufw allow 7777/tcp
```

## Wizard de bienvenida (primera ejecución)

La primera vez que se abre StockFlow en una PC, aparece la pantalla
**Bienvenida** con tres opciones (PC única / Servidor / Cliente). Elegila y
seguí los pasos: la app reinicia y queda en el modo elegido.

Si necesitás cambiar el modo más adelante: **Configuración → LAN**.

## Activar modo servidor

1. Abrir StockFlow en la PC que actuará de servidor.
2. Iniciar sesión como **admin**.
3. Configuración → LAN → **Servidor** → Guardar.
4. Anotar el **PIN de 6 dígitos** que aparece en pantalla.
5. **Reiniciar StockFlow**.

Al volver a abrir, los logs del proceso main muestran:

```
[LAN] modo=server puerto=7777 IP=192.168.1.10 PIN=123456
```

Esa IP + PIN se entregan a cada caja cliente.

## Activar modo cliente

1. Abrir StockFlow en la PC cliente.
2. Iniciar sesión como **admin** (sólo la primera vez, para configurar).
3. Configuración → LAN → **Cliente**.
4. Ingresar IP del servidor (ej. `192.168.1.10`), puerto (default `7777`)
   y el PIN.
5. **Reiniciar StockFlow**.

A partir de ahí, el cliente no usa su base de datos local: todas las
operaciones viajan por HTTP al servidor.

## Autenticación entre cajas

Cada cliente LAN tiene su propio login local. Al hacer login, el server LAN
firma un **JWT (HS256)** corto (12 h) que el cliente envía en
`Authorization: Bearer <jwt>` para los siguientes RPCs. El secret del JWT
deriva del PIN compartido; cuando el PIN se regenera, las sesiones existentes
quedan invalidadas y los clientes deben volver a loguearse.

En el header del cliente aparece un indicador **LAN** verde (conectado) o rojo
(reintentando…). Mientras el indicador esté rojo, la app bloquea operaciones
de escritura (igual que en el caso `readOnly` de la licencia).

## Quota de licencias

Cada PC (servidor o cliente) consume 1 licencia del tenant en la nube.
Si el tenant tiene `licensesQuota = 1` (default), sólo una PC puede activar
licencia. Para multi-caja contactá al soporte para ampliar la quota o
gestionalo desde el panel admin (`PATCH /api/admin/tenants/:id/quota`).

## Troubleshooting

### "Connection refused" desde el cliente

- Verificá que la PC servidor esté corriendo StockFlow.
- Confirmá la IP del servidor con `ipconfig` (Windows) o `ifconfig` (macOS/Linux).
- Probá `curl -X POST http://IP:7777/lan/rpc -d '{}'` desde el cliente.
- Revisá el firewall del SO en el servidor.

### "Token inválido"

El PIN guardado en el cliente no coincide con el del servidor. Volvé a
Configuración → LAN en el servidor y verificá el PIN; reingresalo en cada
cliente.

### El servidor cambió de IP

Si la PC servidor recibe IP por DHCP y cambió, reservala fija en el router
o reconfigurá cada cliente con la nueva IP.

### Hardware de la caja cliente

La impresora térmica, balanza y cajón monedero son **siempre locales** a la
PC cliente. Configurá cada uno desde Configuración → Hardware en esa PC.

## Acceso remoto (túnel): qué se puede y qué no

El acceso remoto (`<comercio>.mistockflow.com`) entrega las visitas de internet
al MISMO `LanServer`, por una puerta aparte atada a `127.0.0.1:7788`
(`tunnelPort`). El servidor sabe que la visita «vino de afuera» por la puerta
por la que entró, no por una cabecera. Por esa puerta no se pide el PIN de la
red local: se entra con usuario y contraseña, y lo que cada uno puede hacer lo
decide su ROL, igual que en el mostrador.

Regla (Bruno, 7/10/17-oct-2026): **desde afuera se hace TODO lo que se hace
sentado en la PC servidor, salvo:**

| Qué | Canal | Dónde se decide | Motivo |
|---|---|---|---|
| Registrar una venta | `sales:create` | `REMOTO_DENIED_CHANNELS` (preload-bridge.ts) → 403 sólo por el túnel | Licencias: una tablet no puede ser una caja más sin terminal paga |
| Convertir un pedido web o un presupuesto en venta | `catalogo:pedidoConvertir`, `quotes:convertToSale` | ídem | Terminan en una venta |
| Abrir y cerrar la caja diaria | `cash:open`, `cash:close` | ídem | La caja es de una PC del local. Verla, su arqueo y un ingreso/egreso suelto (`cash:addMovement`) sí |
| Restaurar respaldo, borrar la operativa, demo, instalar/configurar el lector de facturas o la IA de Flowy, abrir la carpeta de PDF | `backup:restore`, `maintenance:*`, `demo:load/remove/restart`, `facturas:configurar/descargarLector`, `assistant:ia*`, `fiscal:openPdfFolder` | `LAN_SERVER_DENIED_*` → 403 por LAN y por túnel | Tocan la propia PC servidor |
| Licencia, updater, red, archivos y ventanas de la PC | `license:*`, `updater:*`, `lan:*`, `system:*`, `hardware:*`, `print:*`, `desktopWindow:*` | No están en `LAN_ROUTED_GROUPS`: el navegador los contesta local (`webBridge.responderLocal`) | No tienen sentido fuera de la PC |

Las pantallas explican cada caso con un recuadro ámbar (`AvisoRemoto`) en lugar
de un botón gris: Caja (abrir/cerrar), Pedidos web (registrar venta), Presupuestos
(convertir), Backup (restaurar, abrir carpeta), Facturación electrónica
(certificado, carpeta), foto de artículo e Importar (elegir archivo).

Lo que SÍ funciona por el túnel, en el navegador del visitante:

- **Exportar** Excel/PDF: se descargan en el navegador (XLSX) o salen por el
  diálogo de impresión del navegador («Guardar como PDF»).
- **Respaldos**: `GET /lan/respaldo?archivo=<nombre>` baja el zip con la sesión
  (`Authorization: Bearer`) y el permiso `manage_backup`; el botón «Descargar»
  está en Configuración → Backup.
- **Manual**: `GET /lan/manual` sirve el PDF; el menú Ayuda lo abre en otra pestaña.
- **Enlaces externos** (`system:openExternal`): abren otra pestaña.

Pendiente (documentado, no hecho): subir desde el navegador una foto de artículo,
un Excel para importar o el certificado de ARCA. Requiere una ruta de carga de
archivos en el `LanServer` (hoy el cuerpo del RPC está limitado a 2 MB) y que
los handlers reciban el contenido en vez de una ruta del disco del servidor.

Inventario completo canal por canal: lo genera `scratchpad/remoto/inventario.ts`
(lee `buildAllHandlers`, `lanServerAccepts/remotoAccepts` y `responderLocal`).
La batería `electron/__tests__/seguridad-lan.smoke.ts` (Parte 5) recorre una
operación por área por el túnel, con `X-Forwarded-For`, y relee la fila.
