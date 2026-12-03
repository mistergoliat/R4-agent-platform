# ADR-075 — Confirmar en SAP las ventas del chat web: «pagado» y «devuelto» dejan de depender del estado del pedido

- **Identificador:** `R4-DESK-WEB-SALES-SAP-CONFIRMATION-01`
- **Estado:** **Propuesto**, con la fase V1 autorizada por el owner el 2026-12-02 («sí, dale») y, el mismo día, la
  parte de V2 que cuenta solo lo confirmado («sí, que la meta cuente solo lo confirmado»). Encender el envío desde la
  tienda de producción y las fases V3 y V4 necesitan su autorización explícita.
  - Origen: el owner, 2026-12-01 y 2026-12-02.
    - Sobre la lista de estados «pagado» de la tienda: «sirve pero ahí no más, porque las órdenes se crean como
      pagadas».
    - «Las ventas de SAP las leemos desde Master.»
    - Pidió diseñar la confirmación en SAP de las ventas web, para lo pagado y para lo devuelto, como segundo nivel
      después del estado de la tienda.
  - Los despliegues necesitan su OK por SHA.
- **Fecha:** 2026-12-02
- **Amplía:**
  - ADR-059 Decisión 3 («solo cuenta lo pagado, y se revierte»): agrega la factura de SAP como comprobación.
  - ADR-073 Decisión 1 (la copia diaria de ventas de SAP en la mesa): agrega la lectura de los pedidos de la tienda.
- **Relacionados:**
  - ADR-061: lectura interna de pedidos pagados. Esta decisión entrega esa lectura por otra vía.
  - ADR-062 Decisión 6: el resultado llega de los sistemas, no se digita.
  - ADR-074: el cupón agrega un tipo de evidencia; se confirma igual.

> Este repositorio es público. Los nombres de bases, tablas y usuarios, y las cifras medidas, no van aquí: quedan en
> el repositorio privado de la mesa de ventas, junto con la implementación.

## Contexto

- **Qué cuenta hoy como venta de Pesín.** El módulo de la tienda avisa a la mesa cuando un pedido con evidencia del
  chat llega a un estado «pagado», y avisa de nuevo si se anula o se devuelve (ADR-059).
- **Por qué no basta.** En la tienda los pedidos nacen ya en un estado pagado, y los cambios de estado posteriores se
  hacen a mano. El estado dice poco sobre si la venta existió, y menos sobre si se devolvió.
- **Dónde sí queda la venta.** Todo lo que se vende termina facturado en SAP. La mesa ya copia esas facturas cada
  mañana (ADR-073).
- **Lo que falta.** Ningún sistema guarda qué factura de SAP corresponde a qué pedido de la tienda. La copia de
  ventas no trae un campo de referencia.

Una medición de solo lectura sobre tres meses de pedidos, autorizada por el owner, mostró que el vínculo se puede
reconstruir:

- **Más del 95 % de los pedidos válidos de la tienda tiene una factura** con los mismos productos y los mismos
  montos por línea, emitida entre el mismo día y tres días después. Casi todas son del mismo día.
- **Los cupones no estorban:** el descuento del carrito no se reparte en las líneas, así que el monto por línea sigue
  calzando.
- **Cerca de un tercio de los pedidos no se distingue de otro idéntico** (un mismo producto, el mismo día, al mismo
  precio). Se pueden parear por cantidad, pero no decir cuál es cuál.
- **Una nota de crédito no es una devolución.** La mayoría de las que calzan con un pedido son cambios de documento:
  se anula una boleta y se emite otra igual. Hay que contar en neto.
- **La base de la tienda está al día** y vive en el mismo servidor de donde la mesa ya copia las ventas de SAP.

## Decisión 1 — La mesa lee todos los pedidos de la tienda, una vez al día

En el mismo trabajo diario de ADR-073, y con la misma credencial de solo lectura, la mesa copia los pedidos de la
tienda de los últimos 60 días.

- **Qué copia, y nada más:**
  - del pedido: número, referencia, fecha, última modificación, si es válido, estado, y los totales de descuento,
    pago y despacho;
  - de cada línea: código de producto, cantidad y monto neto.
- **Qué no copia nunca:** el cliente, sus direcciones, su correo ni su teléfono. Una prueba falla si la lectura toca
  otra tabla u otra columna.
- **Relee la ventana cada día,** porque un pedido se anula o cambia después de creado.

**Por qué todos los pedidos y no solo los que tienen evidencia del chat.** Los pedidos idénticos se parean por
cantidad: tres pedidos iguales necesitan tres facturas iguales. Si la mesa conociera solo el pedido de Pesín, la
factura de otro cliente con la misma compra lo daría por confirmado aunque nunca se hubiera facturado. Es justo el
caso que preocupa al owner.

**Alternativa descartada:** que el módulo de la tienda envíe cada pedido a la mesa. Obliga a cambiar y desplegar el
módulo, no deja historia para validar antes de encender, y agrega un envío por cada pedido de la tienda. La lectura
diaria usa lo que ya existe.

## Decisión 2 — Un pedido calza con una factura por productos y montos

Un pedido y una factura son «la misma compra» cuando se cumple todo esto:

1. **Los mismos códigos de producto.** Antes de comparar se quitan, en los dos lados, las líneas en $0 (los
   componentes de un pack) y, en la factura, la línea de despacho.
2. **El mismo monto neto por producto,** con una tolerancia de 2 % y un mínimo de $500 por redondeos.
3. **La factura es del mismo día del pedido o de los tres días siguientes.**

- **Se compara el monto, no la cantidad.** Algunos productos se venden por par en la tienda y por unidad en SAP: la
  cantidad no calza, el monto sí. Así no hay que mantener una tabla de equivalencias.
- **No se usa el nombre ni el RUT del cliente:** la mesa no los lee de la tienda.
- **Si SAP llega a traer la referencia del pedido** (Decisión 7), esta regla se reemplaza por el calce exacto.

## Decisión 3 — Se parea en neto y por orden de llegada

Cada mañana, después de la copia, la mesa rehace el pareo completo de la ventana. Es un cálculo sin memoria: con los
mismos datos da siempre el mismo resultado.

1. **Primero se descuentan los cambios de documento.** Cada nota de crédito anula una factura igual del mismo
   cliente. Esa factura deja de estar disponible.
2. **Después se parean los pedidos válidos con las facturas que quedan,** del pedido más antiguo al más nuevo. Cada
   factura se usa una sola vez.
3. **Primero las facturas de la tienda en línea.** Un pedido que no encuentra la suya ahí busca entre las facturas
   emitidas por vendedores, que es donde quedan los pedidos tomados por teléfono.

Lo que sale de ahí, para cada pedido:

| Resultado | Cuándo |
|---|---|
| **Confirmado** | Tiene una factura disponible |
| **Por confirmar** | No tiene factura y es de los últimos 5 días: todavía puede llegar |
| **Sin factura** | No tiene factura y pasaron 5 días |
| **Devuelto** | Estuvo confirmado y su factura quedó anulada por una nota de crédito, sin otra que la reemplace |

- **Un pedido más nuevo nunca le quita la factura a uno más antiguo.** El orden de llegada lo garantiza.
- **Entre pedidos idénticos la factura es intercambiable.** Sirve para saber que todos se facturaron; no para decir
  cuál documento es de cuál pedido. La mesa guarda si el pareo fue único o por cantidad.

## Decisión 4 — Cuenta lo que SAP facturó

Una venta de Pesín pasa por los mismos estados que su pedido:

- **Confirmada:** el pedido tiene factura. **Es lo único que cuenta para la meta.**
- **Por confirmar:** lo informó la tienda y aún no aparece la factura. Se muestra al lado, como lo que viene en
  camino. Una venta de hoy se confirma mañana.
- **Sin factura:** pasaron 5 días. No cuenta, y queda en una lista para revisar.

Lo mismo vale para las ventas asistidas, que siguen siendo una cifra aparte (ADR-059 Decisión 6).

- **Solo los pedidos de hasta el tope de Pesín son venta suya** (owner, 2026-12-02; el mismo tope de ADR-062). Sobre
  ese monto la venta es de un vendedor: esas líneas se guardan y se muestran aparte.
- **El aviso de la tienda no cambia.** El módulo sigue informando qué líneas vienen del chat. Lo que cambia es qué
  hace falta para que cuenten.
- **Con esto, la lista de estados «pagado» deja de ser crítica.** Un pedido que nace pagado y nunca se factura
  simplemente no se confirma. El envío desde la tienda de producción se puede encender sin esperar a tener esa lista
  perfecta.
- **Los pedidos de la tienda de QA no se confirman:** no se facturan. Siguen sin contar.

## Decisión 5 — Una devolución necesita dos señales, o una sola sin dudas

| Qué pasó | Qué hace la mesa |
|---|---|
| La tienda informa la anulación o devolución (ADR-059) | Asiento de reversa, como hoy |
| El pedido queda «Devuelto» por SAP y no hay otro pedido idéntico en la ventana | Asiento de reversa, con SAP como origen |
| El pedido queda «Devuelto» por SAP y hay otros idénticos | No revierte sola. Entra a una lista «posible devolución», porque no se sabe cuál de los pedidos fue |
| La tienda lo anuló, pero SAP lo facturó y no hay nota de crédito | Vale la anulación de la tienda. Queda en la lista para revisar |

- **Un asiento de reversa nunca se edita ni se borra** (ADR-048 Decisión 4). Si la factura reaparece, es un asiento
  nuevo.
- **Una reversa no se aplica dos veces:** si la tienda y SAP informan lo mismo, cuenta una.

## Decisión 6 — Qué se ve

- **Consola, «Lanzamientos» y «Metas y ventas»:** la venta de Pesín muestra lo confirmado como cifra principal y,
  al lado, lo que está por confirmar. Lo asistido, igual y aparte.
- **Consola, una lista corta para revisar:** pedidos sin factura después de 5 días, posibles devoluciones y pedidos
  anulados en la tienda pero facturados. Con el número de pedido y el monto, sin datos del cliente.
- **Un indicador de salud del pareo:** qué parte de los pedidos válidos de hace 5 a 30 días tiene factura. Si baja de
  95 %, la consola avisa: algo cambió en cómo se factura la web, y los números de Pesín no son confiables hasta
  revisarlo.
- **La app de ventas no cambia:** el vendedor no ve métricas del agente.

## Decisión 7 — El arreglo de fondo: que el número del pedido viaje a SAP

Esta regla reconstruye un vínculo que debería existir. Se pide, en paralelo:

1. Saber cómo entran hoy los pedidos de la tienda a SAP: por integración o a mano.
2. Que la referencia del pedido de la tienda quede escrita en el documento de SAP.
3. Que la copia de ventas traiga ese campo.

Cuando eso exista, el calce pasa a ser exacto, los pedidos idénticos dejan de confundirse y las devoluciones se
resuelven solas. Las Decisiones 2 y 3 quedan como respaldo para los documentos sin referencia.

## Fases

| Fase | Qué | Dónde |
|---|---|---|
| V1 | La copia diaria de pedidos, el pareo y el indicador de salud. No cambia ninguna cifra: se mide en producción | Mesa |
| V2 | «Confirmada», «por confirmar» y «sin factura» en la consola, y la meta cuenta lo confirmado. Se enciende el envío desde la tienda de producción | Mesa y consola |
| V3 | Reversa por SAP y la lista para revisar | Mesa y consola |
| V4 | Calce exacto por la referencia del pedido, cuando SAP y la copia la traigan | Mesa |

V1 no depende de nada nuevo. V2 pedía una semana de V1 con el indicador sobre 95 %. El owner autorizó contar solo lo
confirmado el 2026-12-02, con el indicador sobre ese umbral en las primeras corridas reales y una muestra de pedidos
sin factura revisada a mano con él. El envío desde la tienda de producción no se enciende con esta autorización.

Cómo queda V2 en la práctica:

- Cada venta que la mesa entrega a la consola dice su estado: confirmada, por confirmar, sin factura o devuelta.
- La consola suma solo las confirmadas, en la meta y en las cifras por versión. Lo «por confirmar» se muestra al
  lado y no suma. Lo «sin factura» y lo devuelto se muestran aparte.
- Si el pareo deja de correr, las ventas nuevas quedan «por confirmar». Nunca pasan a «sin factura» por una falla
  del pareo.
- El pareo cubre los meses que la consola muestra, para que una venta no pierda su factura mientras está a la vista.

R4 Core no cambia. Pedido, factura y nota de crédito son conceptos de la tienda, de SAP y de la mesa.

## Evaluación (va con la implementación)

- **Pareo, con una tabla de casos sintéticos y su resultado esperado:**
  - un pedido y su factura;
  - tres pedidos idénticos y dos facturas: el más nuevo queda sin factura;
  - un pedido nuevo idéntico nunca desconfirma a uno más antiguo;
  - cambio de documento: factura, nota de crédito y factura nueva. El pedido sigue confirmado;
  - devolución sin otro pedido idéntico: queda devuelto. Con idénticos: va a la lista;
  - factura emitida por un vendedor; pack con líneas en $0; línea de despacho; par en la tienda y unidad en SAP;
  - bordes de la tolerancia y de la ventana de días, con la hora de Chile;
  - pedido anulado en la tienda y facturado sin nota de crédito.
- **Repetibilidad:** correr el pareo dos veces sobre los mismos datos da lo mismo.
- **Alcance de la lectura:** el trabajo solo ejecuta sus consultas fijas; una prueba falla si aparece otra tabla o
  columna.
- **En producción, antes de V2:** el indicador de salud medido una semana, y una muestra de pedidos revisada a mano
  contra SAP. (Hecho en parte: la muestra se revisó con el owner; la semana de medición la acortó su autorización.)
- **V2:** una prueba de punta a punta sobre datos sintéticos con una venta de cada estado, y una que comprueba que
  sin un pareo reciente ninguna venta sale «sin factura». En la consola, pruebas de que solo lo confirmado suma y de
  que una mesa anterior, que no informa el estado, se sigue leyendo como antes.

## Decisiones abiertas del owner

1. ~~Leer los pedidos de la tienda desde la mesa, o que los envíe el módulo.~~ Resuelta el 2026-12-02 al autorizar
   V1: los lee la mesa.
2. ~~Que la meta cuente solo lo confirmado (Decisión 4).~~ Resuelta el 2026-12-02: sí, con lo «por confirmar» a la
   vista.
3. **Los 5 días** antes de dar un pedido por «sin factura». Son los 3 de la ventana más un margen.
4. **Pedir el arreglo de fondo** (Decisión 7) a quien mantiene la integración con SAP y la copia de ventas.
5. **Un usuario de lectura limitado.** La credencial actual puede leer más que estas columnas, y esa base sí tiene
   datos de clientes. Recomendación: pedir uno restringido, o una vista con solo estas columnas, antes de V2.

## Fuera de alcance

- Las ventas de WhatsApp: su evidencia es el pago de Checkout ligado a la cotización (ADR-059).
- Corregir en SAP o en la tienda un pedido mal ingresado.
- Usar este pareo para las ventas de los vendedores: eso es ADR-073 fase S3, que cruza por RUT.
- Guardar datos del cliente de la tienda en la mesa.

## Consecuencias

- La venta de Pesín deja de depender de un estado que se pone solo o a mano: cuenta lo que se facturó.
- La tienda de producción se puede encender para la atribución sin resolver antes la lista de estados.
- Una venta se confirma al día siguiente. La cifra del día siempre tiene una parte «por confirmar».
- Un pedido cuya factura no calza queda fuera de la meta hasta que alguien lo revise. Con la medición actual son
  pocos, y el indicador de salud avisa si dejan de serlo.
- La mesa pasa a leer una segunda base ajena. La lectura es de pocas columnas y sin datos personales, pero la
  credencial es amplia hasta que exista una restringida.
- Entre pedidos idénticos no se sabe cuál fue el devuelto. Esos casos los decide una persona hasta que exista el
  arreglo de fondo.
