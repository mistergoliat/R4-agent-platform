# ADR-073 — Las ventas de SAP en la mesa de ventas: metas por vendedor y «ganada» comprobada

- **Identificador:** `R4-DESK-SAP-SALES-01`
- **Estado:** **Propuesto.**
  - Origen: la revisión del cierre del proyecto con el owner, 2026-11-30 y 2026-12-01.
  - Lo que el owner dijo:
    - Sobre marcar las ventas: «los vendedores difícilmente van a poner ganada solos».
    - Las metas del plan comercial siguen vigentes y se miden sobre **venta neta**.
    - Los vendedores venden por el POS o directo en SAP, y todo termina en SAP.
    - 2026-12-01: la copia de ventas que mantiene Master se actualiza a diario, «nos serviría», y designó el usuario
      de solo lectura con que se lee.
    - 2026-12-01, al revisar el cierre: «las ventas de SAP las leemos desde Master». La fuente queda confirmada.
  - La implementación necesita su OK explícito. Los despliegues necesitan su OK por SHA.
- **Fecha:** 2026-12-01
- **Amplía:** ADR-062 Decisión 6 («el resultado llega de la tienda, no se digita»): agrega SAP como segunda fuente,
  para lo que venden las personas.
- **Relacionados:**
  - ADR-048 revisión 2: metas por vendedor, sin comisiones.
  - ADR-061: lectura interna de pedidos pagados de PrestaShop. Sigue siendo la fuente para las ventas de Pesín.
  - ADR-065: claves del contacto y sus niveles de evidencia.
  - ADR-072: el resumen semanal usa estas cifras cuando existan.

> Este repositorio es público. Los nombres de las bases, tablas y usuarios, y las cifras de venta medidas, no van
> aquí: quedan en el repositorio privado de la mesa de ventas, junto con la implementación.

## Contexto

La mesa no sabe qué se vendió. «Ganada» la marca el vendedor a mano, con una referencia que nadie comprueba, y las
metas por vendedor no se pueden medir.

Una lectura de solo estructura y conteos, autorizada por el owner el 2026-11-30, mostró que la respuesta ya existe en
la base del ERP interno (Master), que mantiene una copia de los documentos de venta de SAP:

- **Documentos:** tipo (factura o nota de crédito), fecha, código de cliente, **código de vendedor**, anulación y
  folio fiscal. No traen el total ni un campo de referencia.
- **Líneas:** código de producto, cantidad y **total neto**.
- **Vendedores:** el nombre de cada código de vendedor.
- La copia se sincroniza **una vez al día, de madrugada**, releyendo los últimos dos meses.

Lo que la medición dejó claro:

- La tienda en línea factura bajo un código de vendedor propio, y es la mayor parte de los documentos.
- Las personas que venden son pocas y cada una tiene su código. No existe un «vendedor general».
- La mayoría de los documentos va a nombre de un cliente genérico, que es un solo código.
- De lo que venden las personas, **la gran mayoría del monto** va a nombre de un cliente con RUT; el resto, a nombre
  del cliente genérico.

## Decisión 1 — La mesa copia las ventas de SAP una vez al día

Un trabajo programado de la mesa corre después de la sincronización de Master y copia a la base de la mesa los
documentos de los últimos 62 días. La primera vez carga 24 meses.

- **Por qué copiar y no consultar en vivo.** Las pantallas de la mesa no deben depender de otro servidor para
  dibujarse, ni cargar una base de producción ajena en cada visita. La copia aísla esa dependencia en un solo trabajo.
- **Qué copia, y nada más:**
  - del documento: tipo, número interno, fecha, código de vendedor, código de cliente, anulación y folio;
  - de las líneas: código de producto, cantidad y total neto.
- **Reemplaza por documento.** Releer la ventana corrige anulaciones y cambios; correrlo dos veces no duplica.
- **Si Master no responde,** el trabajo falla, avisa y no toca la copia anterior. La mesa muestra hasta cuándo llegan
  sus datos de venta.
- **Desfase:** una venta de hoy aparece mañana en la mañana. Se acepta: las metas son mensuales, y el seguimiento a
  un cliente sale al día siguiente en horario hábil, cuando la copia ya trae lo de ayer.

Es la única lectura de la mesa hacia Master. R4 no la hace ni la ve: ningún agente recibe estos datos.

## Decisión 2 — Con qué credencial

Con el usuario de solo lectura que el owner designó.

- La contraseña vive en un archivo de secretos del servidor, con permisos 600. No va a ningún repositorio ni a los
  logs.
- **Riesgo que queda escrito:** ese usuario puede leer más que las tablas que este trabajo necesita. El trabajo solo
  ejecuta tres consultas fijas, pero si la credencial se filtrara, lo expuesto en lectura es más amplio. Queda como
  decisión abierta pedir a Master un usuario limitado a esas tablas.

## Decisión 3 — Cada vendedor declara su código de SAP al registrarse

Decisión del owner, 2026-12-01: «cuando los vendedores se registren en la app de ventas, ellos mismos pongan su
código SAP». Así nadie tiene que armar ni mantener un mapa.

- **Lo elige de una lista, no lo escribe.** La primera vez que entra, la app le muestra los códigos de vendedor de la
  copia con su nombre en SAP, y elige el suyo. Ver el nombre al lado evita el error de tipeo.
- **Un código, una persona.** Un código ya tomado no se puede elegir de nuevo.
- **Un administrador puede corregirlo** desde «Equipo», y marcar un código como «no es una persona» (la tienda en
  línea, un canal mayorista).
- **Cada elección y cada cambio quedan registrados,** con quién y cuándo.
- **Un código sin persona no se le suma a nadie:** aparece como «sin asignar». Nunca se adivina por el nombre.
- Quien no vende en SAP (postventa, por ejemplo) no elige ninguno.

Como no hay comisiones, declarar el código de otro no da plata; aun así, la lista con nombres, la unicidad y el
registro lo dejan a la vista.

## Decisión 4 — Metas por vendedor: se suman, no se cruzan

La venta neta de un vendedor en un mes es la suma de las líneas de sus facturas no anuladas, menos sus notas de
crédito, por su código de vendedor.

- No necesita cruzar nada con las oportunidades.
- Se compara con la meta mensual del plan comercial, que es la misma para todos los vendedores (owner, 2026-12-01).
  El monto es un valor de configuración de la mesa.
- **Proyectos:** el plan pide además un mínimo de ventas grandes por vendedor al mes. Se cuenta cuántos documentos
  de cada vendedor superan el umbral de proyecto del plan, también valor de configuración.
- Lo de la tienda en línea se muestra aparte y no se le acredita a nadie.

**Lo que el plan quiere ver, y por qué importa.** Hay vendedores que ya llegan a su meta, y Pesín no va a generar
toda esa venta. Lo que el owner quiere saber es **cuánto sube el promedio** (2026-12-01). Para eso hay dos cifras:

- **Antes y después.** La copia trae dos años de historia, así que el promedio mensual de cada vendedor antes de
  Pesín sale de los mismos datos, sin pedirle nada a nadie. «Metas y ventas» muestra el mes contra ese promedio.
- **Cuánto nació de Pesín.** La parte de la venta de un vendedor que vino de una oportunidad que le pasó Pesín. Sale
  del cruce de la Decisión 5 y se agrega en la fase S3.

La meta propia de Pesín (su venta en línea) no se mide aquí: es la atribución de ADR-059, que es la prioridad que el
owner fijó el mismo día.

- **Qué cuenta para esa meta (owner, 2026-12-01):** la venta directa y la asistida, las dos.
- Siguen siendo dos cifras distintas. El libro de atribución no cambia y la asistida no pasa a ser venta de nadie
  (ADR-059 Decisión 6): «Metas y ventas» muestra cada una y su suma contra la meta.

## Decisión 5 — «Ganada» comprobada: cruce por niveles

Una venta de SAP se une a una oportunidad abierta según qué tan segura es la coincidencia:

| Nivel | Cuándo | Qué hace la mesa |
|---|---|---|
| Fuerte | El RUT del documento es una clave del contacto de la oportunidad, no es el cliente genérico, la venta es posterior a la creación de la oportunidad, y ese contacto tiene una sola oportunidad abierta | Marca «ganada» sola, con el folio como referencia y el monto neto del documento |
| Débil | Mismo vendedor que el dueño de la oportunidad, fecha dentro de la ventana y monto parecido al cotizado | Se lo propone al dueño: «¿esta venta es de tu oportunidad?». Confirma o descarta con un toque |
| Ninguno | Nada de lo anterior | No hace nada. El vendedor puede seguir marcando «ganada» a mano con el folio |

- **El monto ganado es el del documento**, no el cotizado ni uno digitado (ADR-062 Decisión 6).
- **«Ganada» a mano con folio:** se comprueba contra la copia. Si el folio existe queda «comprobada»; si no aparece
  en tres días, queda marcada para revisión.
- **Una nota de crédito o una anulación** del documento unido agrega un evento de reversa. La oportunidad no se
  reabre sola.
- **El cliente genérico nunca cruza por RUT.** Su código se guarda en la configuración de la mesa, no en un
  repositorio.
- **Las ventas de Pesín** (tienda en línea) no se cruzan por aquí: siguen la regla de ADR-059 y la lectura de pedidos
  de ADR-061.

El nivel «exacto» que se conversó (el folio de la cotización escrito en la venta) no se puede hacer hoy: la copia no
trae un campo de referencia. Queda como mejora si Master lo agrega.

## Decisión 6 — Qué se ve

- **Consola, «Metas y ventas»:** por vendedor, venta neta del mes contra su meta, y los códigos sin asignar. Es el
  tablero «Metas y ventas por vendedor» del lienzo.
- **App de ventas:** cada vendedor ve su propia venta neta del mes. La etiqueta de una oportunidad ganada pasa de
  «informado, sin verificar» a «comprobada en SAP».
- **Ficha de cliente (ADR-065):** las compras del cliente con RUT, desde su primera versión.
- En todas partes se muestra hasta qué día llegan los datos de venta.

## Fases

| Fase | Qué | Dónde |
|---|---|---|
| S1 | La copia diaria, la elección del código al registrarse y la venta neta por vendedor en la lectura de la consola | `pesaschile-sales-desk` |
| S2 | «Metas y ventas» en la consola y «mi venta del mes» en la app | `r4-console`, `pesaschile-sales-desk` |
| S3 | «Ganada» comprobada: niveles fuerte y débil, folio a mano y reversa | `pesaschile-sales-desk` |

S1 y S2 no dependen del cruce y entregan las metas. S3 depende de ADR-065, que define qué claves tiene un contacto.

R4 Core no cambia.

## Evaluación (va con la implementación)

- **Copia:** contra una base desechable con filas sintéticas: carga inicial, relectura de la ventana, una anulación
  que llega después, y Master caído (la copia anterior queda intacta).
- **Venta neta:** facturas menos notas de crédito, anuladas fuera, por mes y por código.
- **Cruce:** una tabla de casos con el resultado esperado: RUT que calza y una sola oportunidad; dos oportunidades
  abiertas del mismo contacto; cliente genérico; venta anterior a la oportunidad; nota de crédito posterior.
- **Alcance de la lectura:** el trabajo ejecuta solo sus tres consultas; una prueba falla si aparece otra tabla o
  columna.

## Decisiones abiertas del owner

1. **Usuario de lectura limitado.** Se parte con el usuario designado. Recomendación: pedir a Master uno limitado a
   las tablas de venta antes de abrir la mesa a los vendedores.
2. **Ventana del nivel débil y «monto parecido».** Recomendación para partir: 30 días y ±10 %.
3. **El campo de referencia en Master.** Si se agrega, lo vendido a nombre del cliente genérico también se puede
   cruzar.
4. **Quiénes cuentan para la meta por vendedor.** La copia tiene varios códigos de personas con ventas.
   Recomendación: cuenta quien se registró como vendedor en la app; los demás códigos se ven aparte.
5. **Las otras metas del plan que esto no mide:** la venta en línea de Pesín (necesita la atribución de ADR-059 y
   una línea base para separar lo migrado de lo incremental), la atención presencial (necesita que los vendedores
   registren al cliente en tienda) y el tiempo liberado (no lo mide ningún sistema).

Resueltas por el owner el 2026-12-01: el mapa de códigos (cada vendedor declara el suyo, Decisión 3) y la meta
mensual (la misma para todos, Decisión 4).

## Fuera de alcance

- Comisiones (ADR-048 revisión 2: no hay).
- Leer SAP directamente o el POS.
- Clasificar clientes por su historial y sugerir próximos productos: usan esta copia, pero son otro paso.
- Corregir en SAP una venta mal asignada.

## Consecuencias

- Las metas por vendedor se pueden medir sin pedirle nada al vendedor.
- «Ganada» deja de depender de que alguien la marque, para la gran mayoría del monto que venden las personas.
- La mesa gana una dependencia nueva, Master, acotada a un trabajo diario. Si Master cambia esas tablas, el trabajo
  falla y avisa; las pantallas siguen funcionando con la copia anterior.
- La mesa guarda RUT de clientes que vienen de SAP. Ya guardaba RUT como clave de contacto; aplica la misma retención
  de ADR-065.
