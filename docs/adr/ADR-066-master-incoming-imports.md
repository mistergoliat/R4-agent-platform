# ADR-066 — Master: Pesín consulta si un producto sin stock viene en camino

- **Identificador:** `R4-MASTER-INCOMING-01`
- **Estado:** **Aceptado** (owner, 2026-12-14: «si dale, podemos activarlo en QA sin problema»). Autoriza M1 y la
  activación solo en QA. La activación en producción (M2) y M3 necesitan autorización aparte.
- **Fecha:** 2026-11-25. **Revisado:** 2026-12-14 (Decisión 6, preventa; aceptado).
- **Mandato:** owner, 2026-11-25.
  - Compartió la documentación de la API de Master, el ERP interno: `GET /api/preventas/importaciones`.
  - Definió el alcance: «las estrategias de precios, costos y todo lo demás no está publicado todavía. Podría ser que
    Pesín por ahora pueda revisar si ese producto va a llegar».
- **Revisión:** owner, 2026-12-14. La tienda de preventa ya es pública. Pidió que Pesín también ofrezca la preventa
  («dale, agrégalo al ADR-066») con los cuatro casos y las reglas de la Decisión 6.
- **Autoridad superior:**
  - Constitución: la salida del modelo no es confiable; los conceptos de dominio quedan fuera de Core; no se agrega
    infraestructura sin necesidad demostrada;
  - ADR-030 (frescura de capacidades acotada por el dueño);
  - ADR-055 (contacto con clientes: el propósito `promesa`);
  - ADR-061 (conectores: Master es un conector de lectura).

## Contexto

**Qué da Master.**
- La API devuelve la mercadería de importación que todavía no se recibe, con una fila por operación y SKU.
- Cada fila trae:
  - el estado de la operación;
  - la cantidad abierta;
  - una ETA, con su tipo: `real` (registrada en la operación), `calculado_etd` o `calculado_pago` (estimada con el
    historial del proveedor), o `sin_dato`.
- Trae todo en cada llamada, sin filtros. Se autentica con un token Bearer que actúa con los permisos de su usuario.
- La cantidad no descuenta lo ya vendido en preventa (lo dice la documentación de Master).

**Hoy, ante un producto sin stock, Pesín solo puede decir que no hay.** No sabe si viene en camino.

**El SKU de Master coincide con el de la tienda.** Verificado el 2026-11-25 con una lectura en la base de la tienda:
- el SKU de ejemplo `FF1105R` es la referencia del producto activo 867;
- los 1.049 productos activos y sus 398 combinaciones tienen referencia;
- el catálogo de R4 ya entrega el `sku` de cada producto y de cada variante.

**Lectura real con token, 2026-12-14:**
- Todo lo que viene en camino trae fecha, y ninguna fecha está ya pasada.
- Master ya asocia la mayoría de sus SKU a un producto de la tienda: entrega la imagen del producto en la tienda.
- El estado es texto libre y cambia de mayúsculas («En Origen» y «En origen»).
- Hay dos campos que la documentación no trae: `ordenes_compra` y `reservado`. Pesín no usa ninguno.

**La tienda de preventa** es una tienda aparte y pública. Su vitrina lee un catálogo sin autenticación. Por cada
producto y lote, ese catálogo trae:
- el estado del lote (`NO LLEGA AUN` o `ARRIBADO`) y su fecha de llegada;
- si el lote está vigente;
- el descuento de preventa;
- el saldo que le queda.

Cruzado con Master el 2026-12-14:
- casi todos los productos en preventa también vienen en una operación de Master;
- algunos lotes publican una fecha anterior a la ETA de Master;
- algún producto se vende en preventa sin ninguna operación de Master.

**El saldo de preventa no ve lo que se vende por otros canales.** Las ventas que registra Master no descuentan el saldo
de la tienda de preventa, y al revés. Por eso, hasta que compartan un mismo saldo, una oferta de preventa queda
«sujeta a confirmación».

**Fuera de alcance, a pedido del owner:** los precios (salvo el % de descuento de preventa) y los costos.

## Decisión 1 — Qué hace Pesín

- Una lectura nueva del paquete de Ventas, `catalog.incoming`. Recibe los SKU de productos que Pesín ya leyó en el
  catálogo y responde, por cada SKU, si viene en camino y cuándo.
- Pesín la usa cuando un producto está sin stock, o cuando el cliente pregunta cuándo llega algo.
- Cuando corresponde, la respuesta trae además una oferta de preventa (Decisión 6).
- **Pesín nunca:**
  - dice cantidades ni el saldo de un lote;
  - reserva, aparta o vende unidades desde el chat;
  - ofrece una preventa fuera de las reglas de la Decisión 6;
  - promete una fecha de despacho.

## Decisión 2 — Cómo dice la fecha (owner, 2026-11-25: «graduada»)

La lectura entrega la fecha ya convertida en la frase que corresponde; Pesín no interpreta la ETA.

| ETA de Master | Qué entrega la lectura | Ejemplo |
|---|---|---|
| `real`, futura | La fecha | «llega a bodega aproximadamente el 10-12-2026» |
| `calculado_etd` o `calculado_pago`, futura | Solo la quincena | «se espera para la segunda quincena de diciembre» |
| `sin_dato`, o una ETA ya pasada sin que la operación se reciba | Sin fecha | «viene en camino, sin fecha confirmada» |

- Siempre aclara que es la llegada a bodega: el despacho se suma después.
- Si el mismo SKU viene en varias operaciones, vale la que llega primero. Una fecha real gana sobre una calculada.

## Decisión 3 — Qué cuenta como «viene en camino» (owner, 2026-11-25)

- Solo las operaciones `En Origen` y `En Camino`, comparadas sin distinguir mayúsculas.
- `En Bodega - Ingresado` e `ingresado a sap` ya llegaron: el stock aparece pronto en la tienda y Pesín no las
  menciona.
- Un estado desconocido no cuenta: se registra para revisarlo y Pesín no lo menciona.

## Decisión 4 — Dónde vive cada cosa

| Pieza | Dónde | Por qué |
|---|---|---|
| Clientes HTTP de Master y del catálogo de preventa, con sus esquemas | Junto a la lectura, en el paquete de Ventas (`agents/sales/src/capabilities/catalog-incoming.ts`), como `customer.store_orders` (ADR-084) | Importaciones y preventa son conceptos de dominio: nunca en Core. Una sola lectura los usa; un paquete aparte por cliente no se justifica. Cada fuente tiene su configuración y su copia; la de preventa no lleva token |
| La lectura `catalog.incoming` y sus frases | Paquete de Ventas | Las reglas de las Decisiones 2 y 6 son de Ventas |
| La copia de la oferta y la del catálogo de preventa | En memoria de cada worker, renovadas cada 30 minutos | La documentación de Master recomienda 15 a 60 minutos. Son 2 o 3 workers, es decir, unas 6 llamadas por hora a cada fuente. Sin tabla ni proceso nuevo |
| El token | Baúl de la consola (`~/.config/r4/secrets/connectors/master.env`, clave `R4_MASTER_API_TOKEN`), con la tarjeta Master de Conectores | Como ClickUp: nunca en el repositorio, en los logs ni en el chat |

- **Si Master no responde,** la copia anterior sirve por hasta 2 horas. Pasado ese tiempo, la lectura dice «no
  disponible» y Pesín no menciona llegadas.
- **Si el catálogo de preventa no responde,** rige la misma regla de 2 horas. Pasado ese tiempo, Pesín dice solo la
  llegada de Master, sin oferta de preventa.
- **La frescura** sigue el ADR-030: cada respuesta lleva la hora de la copia.

## Decisión 5 — El acceso (owner, 2026-11-25; actualizada 2026-12-14)

- El 2026-11-25 el owner dijo «mi token por ahora»: R4 partía con su token personal.
- **El 2026-12-14 el owner entregó un token dedicado a R4** («el token es dedicado a R4»). R4 ya no actúa con los
  permisos del owner, y revocar ese token no afecta a nadie más.
- R4 solo llama a esta ruta de lectura.
- **Confirmado el 2026-12-14** por el responsable de Master, a través del owner: ese token solo puede leer la lista de
  importaciones.
- El catálogo de preventa no necesita token: R4 lee lo mismo que ve cualquier visitante de esa tienda.

## Decisión 6 — Preventa (owner, 2026-12-14)

**Cuándo Pesín ofrece preventa.** Solo si se cumplen todas estas condiciones:
- el producto viene en una operación de Master `En Origen` o `En Camino` (Decisión 3);
- tiene un lote de preventa vigente, en `NO LLEGA AUN`, con fecha futura y con saldo mayor que cero;
- la fecha del lote no es anterior a la ETA de Master.

**Qué dice en cada caso.**

| Caso | Qué responde Pesín |
|---|---|
| 1. Viene en camino y tiene preventa que cumple las condiciones | La llegada a bodega (Decisión 2), el % de descuento de preventa, la entrega estimada del lote y el link a la ficha en la tienda de preventa, «sujeto a confirmación» |
| 2. Viene en camino, sin preventa | Solo la llegada a bodega, como hasta ahora |
| 3. En preventa, pero sin operación en Master | No ofrece la preventa. Se registra para revisarlo |
| 4. Ni en Master ni en preventa | Que no lo tiene entre lo que viene en camino. Pide confirmar el producto u ofrece a una persona |

Ejemplo del caso 1, con datos ficticios:

> «Está sin stock en la tienda, pero viene en camino: llega a bodega aproximadamente el 15-03-2027. Si lo quieres
> asegurar, está en preventa con 15 % de descuento y entrega estimada desde el 22-03-2027, sujeto a confirmación:
> [link a la ficha de preventa]».

**Qué fecha usa.**
- La llegada a bodega sale siempre de Master (Decisión 2).
- La entrega de la preventa es la del lote. Pesín la dice solo si no es anterior a la ETA de Master.
- Si es anterior, el lote no cumple las condiciones: Pesín no ofrece esa preventa y se registra para revisarlo.

**Qué no hace.**
- No dice el saldo del lote ni el precio. Dice solo el % de descuento; el precio se ve en la ficha.
- No reserva ni vende: el cliente compra en la tienda de preventa.

**«Sujeto a confirmación».** Se dice mientras el saldo de la tienda de preventa no descuente lo vendido por otros
canales (Contexto). Se quita cuando exista un saldo compartido, con una revisión de este ADR.

## Fases (cada una requiere autorización del owner)

| Fase | Contenido |
|---|---|
| M0 | Este ADR |
| M1 | Los clientes de Master y de preventa, la lectura y su evaluación con datos ficticios. La versión `sales-web@40` (= @38 + la lectura), activada solo en QA (owner, 2026-12-14) |
| M2 | `sales-web@40` en producción, y una versión del carril de WhatsApp con la lectura. Prueba L3 con el token dedicado a R4 y activación |
| M3 | (Más adelante) Aviso cuando llegue: el propósito `promesa` del ADR-055, si el owner lo autoriza |

## Evaluación

Se entrega con el código:
- las frases de la Decisión 2 por tipo de ETA, incluida la ETA ya pasada;
- el filtro de estados, incluido un estado desconocido;
- un SKU que viene en varias operaciones;
- Master caído: primero la copia anterior; pasadas 2 horas, «no disponible»;
- los cuatro casos de la Decisión 6, más:
  - un lote con fecha anterior a la ETA de Master;
  - un lote sin saldo;
  - un lote vencido o ya `ARRIBADO`;
  - el catálogo de preventa caído;
- casos de conversación:
  - producto sin stock que viene en camino, con preventa y sin ella;
  - producto sin stock que no viene;
  - cliente que pide la cantidad o el saldo, y Pesín no lo da;
  - cliente que pide reservar, y Pesín da el link a la preventa sin reservar nada;
  - toda oferta de preventa lleva «sujeto a confirmación».

## Decisiones abiertas

1. Pedirle a Master un código fijo de estado, además del texto libre.
2. El saldo compartido entre la tienda de preventa y Master. Cuando exista, se quita «sujeto a confirmación»
   (Decisión 6).

**Cerrada en M1:** el link a la ficha de preventa es `<tienda de preventa>/producto/<código compuesto del lote>`, la
ruta que usa la propia tienda de preventa.

## Fuera de alcance

- Reservas, ventas desde el chat, cantidades, saldos, precios (salvo el % de descuento de preventa) y costos.
- Escribir en Master o en la tienda de preventa.
- Avisos de llegada (fase M3).
