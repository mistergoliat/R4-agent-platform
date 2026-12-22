# ADR-087 — Stock de la tienda física para el agente: un nivel por producto, nunca la cantidad

- **Identificador:** `R4-STORE-STOCK-01`
- **Estado:** **Aceptado** por el owner el 2026-12-22 hasta dejarlo funcionando en QA («dale, parte con el stock de la
  tienda»). Producción necesita otra autorización, para la mesa de ventas y para el agente.
- **Fecha:** 2026-12-22.
- **Enmienda:** ADR-073 Decisión 1. Decía que R4 no ve nada de lo que la mesa lee del ERP interno. Desde ahora recibe
  una sola cosa: el nivel de stock de la tienda por producto (Decisión 2).
- **Relacionados:** ADR-062 (canal firmado entre R4 y la mesa), ADR-066 (copias en memoria de fuentes externas),
  ADR-076 (dirección y horario, en el conocimiento firmado).

> Este repositorio es público. Los nombres de bases, tablas, bodegas y las cifras medidas quedan en el repositorio
> privado de la mesa de ventas.

## Contexto

- Los visitantes preguntan si pueden ir a comprar a la tienda y si el producto está ahí. El agente no lo sabe: el stock
  que ve es el de la tienda en línea, que sale de otra bodega. Hoy consulta al equipo, y muchas de esas consultas vencen
  sin respuesta.
- Hay productos que la tienda en línea muestra agotados y que están en la tienda física. El agente los da por agotados.
- El ERP interno mantiene una copia del inventario por bodega, renovada una vez al día, de madrugada. La mesa de ventas
  ya lee ese ERP con un usuario de solo lectura (ADR-073).

## Decisión 1 — La mesa lee, R4 pregunta

La mesa agrega una consulta fija, de solo lectura: el stock de la bodega de la tienda. R4 no se conecta al ERP.

R4 la pide a la mesa por el mismo canal firmado de ADR-062, con la misma clave: `GET /api/r4/store-stock`. La firma cubre
la hora y la ruta, así que no sirve para otra llamada.

Las dos partes guardan la respuesta en memoria 30 minutos. R4 no usa una copia de más de dos horas (ADR-066 Decisión 4).
No hay tabla nueva: la fuente cambia una vez al día y se puede volver a leer.

## Decisión 2 — R4 recibe un nivel, no una cantidad

| Nivel | Cuándo |
|---|---|
| `available` | 3 o más; 6 o más si se vende por par (mancuernas y discos, que el ERP cuenta de a uno) |
| `few` | Queda alguna, pero menos que eso |
| `none` | 0 |
| `unknown` | Todo lo demás (Decisión 3) |

El nivel lo calcula la mesa. La cantidad no sale de ahí, así que el agente no la puede decir.

## Decisión 3 — Ante la duda, `unknown`

- El producto no se actualizó en la última copia (más de 26 horas). Una copia puede terminar «bien» y venir incompleta:
  se mira la fecha de cada producto, no la de la copia.
- Es un pack. Su stock propio es cero y la composición del ERP no siempre calza con la de la tienda en línea.
- El producto no aparece, o la mesa no responde.

`unknown` nunca se dice como «no hay»: el agente consulta al equipo, igual que hoy.

## Decisión 4 — Va dentro de la lectura del producto

`catalog.get_product_context@4` es la versión 3 más `storeStock`, en el producto o en cada variante.
`catalog.get_products_context` lo trae igual. No hay una capacidad nueva: el agente ya lee el producto cuando le preguntan
por él, y así no gasta otra llamada al modelo.

`catalog.incoming@2` (cuándo llega algo agotado, ADR-066) también lo trae. En la primera prueba, a «¿cuándo les llega?» el
agente respondió una de dos veces solo con la fecha, sin decir que el producto estaba en la tienda: no había leído el
producto.

El campo solo existe en los perfiles que lo declaran. El primero es sales-web@51 (= @49 más esto).

## Decisión 5 — Qué dice el agente

- `available`: está en la tienda. Da la dirección y el horario del conocimiento firmado.
- `few`: quedan pocas. Ofrece pedirle al equipo que lo confirme antes de que la persona vaya.
- `none`: no está en la tienda. Ofrece despacho o retiro en bodega si se puede comprar en línea.
- `unknown`: consulta al equipo.
- Agotado en línea y presente en la tienda: lo dice primero, antes de hablar de llegadas o reemplazos.

Nunca dice cuántas unidades hay, nunca promete guardar una y nunca afirma que el precio en la tienda es el de la web.

A «¿puedo ir a comprar directo?» responde que sí: la tienda le vende a cualquiera que llegue.

La regla va en un bloque propio de las instrucciones, para poder pasarla a una skill (ADR-085) sin reescribirla.

## Evaluación (va con la implementación)

- **Mesa:** niveles y pares; una prueba falla si la consulta toca otra tabla o columna; firma de otra ruta, rechazada.
- **R4:** la lectura de producto con y sin nivel, con la mesa caída y con una respuesta mal formada; @49 no cambia.
- **Examen fijo:** sales-web@51 no puede fallar un caso que @49 pasa. Se agregan casos de la tienda, escritos desde
  preguntas reales: hay, quedan pocas, no hay, agotado en línea y presente en la tienda, sin dato, y «¿cuántas quedan?».

## Fuera de alcance

- Reservar una unidad en la tienda.
- Mostrar este stock en la tienda en línea o en la mesa de ventas. Una pantalla nueva pasa primero por el lienzo.
- Otras bodegas.
- WhatsApp, Instagram y Facebook.

## Decisiones abiertas del owner

1. Si el precio de la tienda es el mismo de la tienda en línea. Con la respuesta firmada en el conocimiento, el agente
   la puede decir.
2. Si algo que solo está en la tienda se puede despachar desde ahí. Hoy el agente lo consulta al equipo.

## Consecuencias

- El agente responde solo la mayoría de las preguntas sobre la tienda.
- El dato es de la madrugada: una unidad se puede vender durante el día. Por eso `available` parte en 3 y por eso `few`
  se confirma.
- Si la copia del ERP falla un día, ese día todo queda en `unknown` y el agente vuelve a consultar.
