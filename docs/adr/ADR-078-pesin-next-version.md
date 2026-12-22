# ADR-078 — La próxima versión de Pesín: lo de la web también en WhatsApp, modelo superior firmado, reclamos, ofertas y tema de cada consulta

- **Identificador:** `R4-SALES-NEXT-VERSION-01`
- **Estado:** **Aceptado** por el owner el 2026-12-05 («démosle con las 4»), que autoriza construir N1, N2, N3 y N5.
  Activar una versión (N4) necesita, además, su autorización por SHA exacto.
- **Fecha:** 2026-12-03 (decisiones del owner del 2026-12-03 incorporadas).
- **Mandato:** owner, 2026-12-03: «si, parte con el diseño de la nueva versión de Pesín». El contenido viene de la
  revisión del cierre del proyecto (2026-11-30):
  - complementos y presupuesto también en WhatsApp, como texto;
  - «modelo superior»: candidatos por precio con tope de salto, que el curador propone y el owner firma; Pesín ofrece
    solo los firmados, una vez por conversación;
  - reclamo detectado en el texto, con el mismo destino que la calificación «Mal»;
  - Pesín puede destacar las ofertas publicadas de la tienda, sin otorgar descuentos;
  - el tema de cada consulta a una persona, con la lista de temas que el owner aprobó;
  - el examen de comportamiento, diferido por el owner a esta fase.
- **Autoridad superior:** Constitución («la salida del modelo no es confiable»; «las escrituras requieren ejecución
  gobernada»; «la evaluación va con la implementación»); ADR-058 (grafo de la tienda y su curador); ADR-062 (CRM en la
  mesa de ventas, regla O1); ADR-067 (satisfacción); ADR-076 (conocimiento firmado).
- **Coordina con:** ADR-079 (responder primero): `desk.opportunity.record@3` puede ir después de la respuesta;
  el traspaso de un reclamo va antes, con el texto de Pesín solo si el traspaso quedó registrado. ADR-079 entra en la
  versión siguiente a esta, para no mezclar cambios en un mismo examen.
- **Modifica:**
  - ADR-058: agrega un tipo de relación, «modelo superior», con su regla de propuesta.
  - ADR-062: el registro de oportunidad (`desk.opportunity.record`) gana una versión con `topic`.

## Contexto

- **Lo que la web hace y WhatsApp no.** El chat web arma gimnasios por pasos, sugiere complementos y reemplazos sobre el
  grafo firmado (`catalog.build_step`, `catalog.replacements`) y ajusta el plan al presupuesto del cliente
  (`budgetMaxClp`). El carril de WhatsApp no tiene nada de eso:
  - su perfil nunca otorga esas capabilities;
  - el worker carga el grafo firmado solo para perfiles web;
  - su definición no tiene el bloque de armado;
  - WhatsApp no muestra tarjetas ni botones.
- **Modelo superior.** No existe en ningún lado. La definición del carril dice lo contrario («Ayuda a elegir bien, no
  a comprar más»). Una prueba sobre la copia de la tienda mostró que:
  - la regla por precio acierta cuando la categoría más profunda tiene una sola clase de producto;
  - falla cuando la categoría mezcla clases (un collarín contra un accesorio de otra cosa).
  Por eso el owner eligió que el curador proponga y que él firme cada par.
- **Reclamos.**
  - Nada detecta hoy un reclamo en el texto.
  - Una calificación «Mal» abre solo un incidente bajo (ADR-067, fase S1).
  - El owner decidió (2026-11-30) que un «Mal» agradece, dice que una persona lo contactará y abre un caso para una
    persona; eso no está construido.
- **Ofertas.**
  - Catálogo entrega el precio con su promoción vigente, y Pesín cotiza con él.
  - La cotización promocional formal está construida y depende de un interruptor por entorno. Verificado en el host
    el 2026-12-05: encendido en el carril de WhatsApp, en la web y en QA.
    Desde la #223 una promoción sin fecha de término también es cotizable con el interruptor encendido.
  - No existe una lectura de «qué está en oferta en esta categoría».
- **Tema.** Las consultas y traspasos no tienen campo de tema. La clasificación cerrada que ya pasa a la mesa de ventas
  es el registro de oportunidad.

## Decisión 1 — Armar con complementos y presupuesto también en WhatsApp, como texto

- La versión nueva del carril otorga `catalog.build_step` y `catalog.replacements`, las mismas capabilities de la web,
  sin cambios en ellas.
- El worker carga el grafo firmado también para ese perfil. Hoy la condición es «perfil web»; pasa a ser el conjunto
  de perfiles que otorgan esas capabilities. Un perfil que las otorga sin grafo cargado no se compone (falla cerrado),
  igual que el conocimiento firmado.
- **El bloque de armado del carril es de texto**, porque WhatsApp no tiene tarjetas ni botones:
  - el presupuesto se pregunta en palabras («¿con cuánto quieres armarlo?»), se anota como hecho de la memoria de
    trabajo (como hoy) y se pasa en `budgetMaxClp`;
  - cada paso muestra como máximo tres opciones, con nombre y precio, en un mensaje corto;
  - el cliente responde con el nombre o diciendo cuál;
  - los complementos se ofrecen sobre lo que el cliente ya eligió, nunca como lista larga.
- No cambia ninguna regla de verdad: productos, precios, stock y despacho salen solo de las capabilities.

## Decisión 2 — Modelo superior, solo firmado

- **Relación nueva en el grafo: `up`** («Modelo superior»), de un producto a otro.
- **La propone el curador** (ADR-058) con una regla fija:
  - misma categoría más profunda;
  - precio mayor, sin tope de salto (owner, 2026-12-03: «no le pongamos tope»);
  - a lo más un candidato por producto: el de precio mayor más cercano.
  Entra como propuesta, igual que cualquier cambio del curador.
- **El owner firma cada par.** Un par que no tiene sentido (otra clase de producto) se rechaza y no vuelve a
  proponerse.
- **Pesín no busca nada al conversar.** El curador propone los pares fuera de la conversación; Pesín solo lee una
  relación ya firmada. Si un producto no tiene superior firmado, Pesín simplemente no ofrece nada: no espera ni se
  bloquea.
- **Cómo lo ve Pesín.** La lectura de contexto de producto (`catalog.get_product_context`) agrega
  `derived.signedUpgrade` (la referencia del producto superior) cuando el grafo firmado tiene esa relación. No hay
  capability nueva. Para hablar del superior, Pesín lee su contexto como el de cualquier producto.
- **La regla en la definición:**
  - se ofrece **una vez por conversación**, cuando el cliente está eligiendo ese producto y antes de cotizar;
  - se dice la diferencia concreta que muestran los datos de los dos productos, nunca «mejor» o «premium» en general;
  - si el cliente no lo quiere, no se repite;
  - «ayuda a elegir bien, no a comprar más» sigue siendo el criterio: el superior es una opción, no una presión.

## Decisión 3 — Reclamo detectado en el texto

- **Qué es un reclamo:** el cliente dice que algo salió mal con un pedido, una entrega, un producto recibido o la
  atención. Ejemplos: «me llegó la barra doblada»; «llevo una semana esperando el despacho»; «nadie me contestó
  ayer».
  - No es reclamo una pregunta sobre garantía o devoluciones sin un problema propio («¿qué garantía tiene?»).
- **Qué hace Pesín:**
  - responde con sus palabras (sin texto fijo), reconociendo el problema y diciendo que una persona del equipo lo va a
    contactar;
  - pide un traspaso (`request_handoff`) con un resumen del problema;
  - registra la oportunidad con `trigger: traspaso` y `topic: reclamo` (Decisión 5).
- **En el chat web** el visitante es anónimo: «una persona te va a contactar» no se puede cumplir sin un dato de
  contacto. Ahí Pesín pide el correo con que compró (y el número de pedido, si lo tiene) antes de pasar el caso.
  - Ejemplo: «quiero devolver mi equipo porque viene malo», sin sesión iniciada → Pesín reconoce el problema, pide el
    correo de la compra y el número de pedido, y pasa el caso a Postventa.
  - **Pesín no comprueba ese correo ni muestra datos de un pedido a partir de él**: cualquiera puede escribir un correo
    ajeno. La persona de Postventa lo lee en la conversación y confirma con el cliente escribiéndole a ese correo.
  - Que el correo una el caso con la ficha del cliente y sus compras depende de las llaves de contacto hacia la mesa
    (ADR-065, propuesto): hoy la mesa recibe solo una referencia opaca del contacto.
  - Si el visitante no quiere dar un correo, Pesín le indica el contacto de postventa del conocimiento firmado
    (ADR-076). No promete un contacto que no puede ocurrir.
- **No promete** plazos, cambios, devoluciones ni compensaciones. Eso lo decide la persona.
- **Lo que se ajustó al construir (N3, 2026-12-05):**
  - En el chat web no hay traspaso a una persona (`request_handoff` hace que la plataforma diga que nadie puede atender ahí). Por eso en `sales-web@27` Pesín pide el correo, registra la oportunidad con `trigger: traspaso` y `topic: reclamo` (la mesa la deja en el pozo de Postventa, marcada «Reclamo») y no pide traspaso.
  - En WhatsApp, con el kernel de hoy, `request_handoff` termina el turno sin respuesta de Pesín: al cliente le habla el aviso fijo de la plataforma. Que Pesín lo diga con sus palabras llega con ADR-079 (`replyOnSuccess`).
- **Destino (owner, 2026-12-03: «los reclamos van a postventa»):** el caso entra a la mesa de ventas en el pozo de
  Postventa, marcado «Reclamo» y arriba de la bandeja, sea por un pedido, una entrega, un producto o la atención.
- La calificación «Mal» (ADR-067) debe llegar al mismo destino. Eso es una enmienda de ADR-067: el evento de
  calificación es de la plataforma, no de Pesín. Este ADR solo fija el destino común.
- Sin palabras clave ni clasificador aparte: lo decide el modelo con la regla de la definición, y la evaluación lo mide
  (Evaluación).

## Decisión 4 — Ofertas publicadas de la tienda

- Cuando un producto que Pesín leyó tiene una promoción vigente, Pesín la dice claramente: precio normal y precio de
  oferta, como los entrega Catálogo.
- Lo que pasa con la cotización sigue a ese interruptor, sin cambios: encendido, la oferta puede quedar en la
  cotización; apagado, Pesín dice, como hoy, que esa oferta no puede quedar en una cotización formal.
- **Pesín nunca otorga un descuento** ni inventa una oferta; la política vigente del owner sigue igual.
- **Fuera de esta versión:**
  - ofrecer una alternativa en oferta de la misma categoría, porque Catálogo no tiene la lectura (se le pide aparte);
  - el aviso al vendedor «el producto que cotizó está en oferta».

## Decisión 5 — El tema de cada consulta y traspaso

- **Versión `desk.opportunity.record@3`:** campo `topic`, obligatorio cuando `trigger` es `consulta` o `traspaso`;
  ausente en los demás. Es una lista cerrada, la que aprobó el owner el 2026-11-30.

| Grupo | Temas |
|---|---|
| Antes de comprar | `producto` (producto y medidas), `precio` (precio y cotización), `stock` (stock y llegada), `despacho` (despacho y plazos), `retiro` (retiro y tienda), `pago`, `mayorista` (mayorista y empresas) |
| Postventa | `estado_pedido`, `entrega` (coordinar entrega), `garantia` (garantía, cambios y devoluciones) |
| SAC | `armado` (armado e instalación), `mantencion` (mantención y repuestos) |
| Aparte | `reclamo` (reclamo por atención o por un pedido), `otros` |

- Es un dato que pasa a la mesa de ventas, como `intent`. **El pack no cambia su comportamiento por el tema**
  (ADR-062 O1). La única excepción es que Pesín pide el traspaso de un reclamo, y esa regla está en la definición, no
  en código que lea el campo.
- **Orden de despliegue:** primero la mesa de ventas acepta `@3`, porque su lector es estricto; después R4.
- La mesa guarda el tema y muestra la marca «Reclamo». La consola cuenta los temas (los 10 primeros, en Calidad) en
  una fase posterior.

## Decisión 6 — Versiones nuevas

| Canal | Nueva | Base (rollback) | Qué agrega |
|---|---|---|---|
| WhatsApp (carril) | `sales-production@32` | la versión activa al momento de N3 | Decisiones 1 a 5 |
| Chat web | `sales-web@27` | la versión activa al momento de N3 | Decisiones 2 a 5 (el armado ya lo tiene) |

- Supuesto: el próximo despliegue deja activas `sales-production@31` y `sales-web@26` (las que leen el conocimiento
  firmado), y las nuevas se construyen sobre ellas. Si N3 llega antes, la base y el rollback son las versiones activas
  entonces.

- Instagram y Facebook quedan en `@4`: sus canales están apagados. Copiar estos bloques es una versión aparte cuando se
  enciendan.
- Si ADR-066 (productos en camino) tiene su lectura construida antes, puede entrar en estas mismas versiones; si no, va
  después.

## Fases

| Fase | Qué | Autorización |
|---|---|---|
| N1 | Curador: relación `up` con su regla de propuesta; la consola la muestra para firmar. Sin cambio en Pesín | Autorizada (2026-12-05) |
| N2 | Mesa de ventas: acepta `desk.opportunity.record@3` (`topic`), guarda el tema y muestra «Reclamo» | Autorizada (2026-12-05) |
| N3 | R4: registro `@3`, `derived.signedUpgrade`, grafo en el worker del carril, `sales-production@32` y `sales-web@27`, con la evaluación de abajo | Autorizada (2026-12-05) |
| N4 | Prueba con el modelo real (L3) y activación por SHA exacto; la base queda de rollback | Pendiente |
| N5 | Consola: los 10 temas más frecuentes en Calidad | Autorizada (2026-12-05) |

## Evaluación (va con la implementación)

- **Unitarias y de contrato:**
  - cada versión nueva es su base más lo de este ADR;
  - el carril `@32` otorga las capabilities del armado y falla cerrado sin grafo;
  - `derived.signedUpgrade` aparece solo con relación firmada;
  - `topic` es obligatorio solo con `consulta` o `traspaso`;
  - el pack no compara `topic` ni `intent` (ADR-062 O1);
  - la regla de propuesta `up` del curador: misma categoría, el precio mayor más cercano y un candidato.
- **Escenarios del arnés**, con modelo guionado:
  - armado en WhatsApp con presupuesto, sin pasarse;
  - modelo superior ofrecido una vez y no repetido después de un «no»;
  - sin relación firmada, ningún superior;
  - reclamo con traspaso y `topic: reclamo`;
  - pregunta de garantía sin reclamo, sin traspaso;
  - oferta dicha con sus dos precios y sin descuento propio.
- **El examen de comportamiento**, diferido a esta fase: el conjunto adversarial con conversaciones reales del piloto,
  más casos nuevos de reclamo, presupuesto y superior. Se corre sobre las dos versiones nuevas y sus bases, y su
  resultado decide N4.
  - Si la retención de conversaciones (ADR-070) se activa antes del examen, su conjunto se exporta antes, ya
    anonimizado: la retención borra contenido según canal y antigüedad.
- **Compuerta L3:** casos con el modelo real antes de activar.

## Decisiones del owner

1. **Pozo de un reclamo:** decidido el 2026-12-03, Postventa (Decisión 3).
2. **Tope de salto del modelo superior:** decidido el 2026-12-03, sin tope (Decisión 2).

## Fuera de alcance

- Activar cualquier versión.
- La enmienda de ADR-067 para que «Mal» llegue al mismo destino.
- Ofertas de otra categoría y el aviso al vendedor de un producto en oferta.
- Instagram y Facebook.
- Cambiar el modelo de lenguaje.

## Consecuencias

- Sin migraciones en R4. La mesa de ventas agrega una columna para el tema en N2.
- El worker del carril carga el grafo firmado: más memoria por worker. Se mide en N3 antes de activar, porque la
  memoria del host es el primer límite, y con todo lo que corre en el host a la vez (producción y el entorno de QA de
  la web), no solo producción.
- Las definiciones crecen: los bloques de armado (carril), superior, reclamo y ofertas.
- **Latencia.** En QA, 8 de 31 pasos antes de una respuesta fueron `sales.workspace.update` o
  `desk.opportunity.record`, de 2,5 a 4 s cada uno, y el owner quiere sacarlos del camino de la respuesta (diseño
  aparte, en curso). Este ADR no agrega llamadas: el tema viaja en el mismo registro que ya se hace. Si ese registro
  sale del camino de la respuesta antes de N3, `topic` va con él; el traspaso de un reclamo sí queda en el camino,
  porque Pesín tiene que decirle al cliente que lo pasó.
