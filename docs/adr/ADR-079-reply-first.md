# ADR-079 — Responder primero y en menos pasos: anotaciones después de la respuesta, acciones agrupadas y respuestas que salen con su resultado

- **Identificador:** `R4-CORE-REPLY-FIRST-01`
- **Estado:** **Aceptado** por el owner el 2026-12-04 («acepto el adr»). Aceptar el diseño no autoriza ninguna fase:
  cada una necesita la palabra explícita del owner.
- **Fecha:** 2026-12-04.
- **Mandato:** owner, 2026-12-04, sobre el chat web: «todavía siento que se demora mucho en responder»; «optimicemos todo
  sin tocar el módulo»; y, sobre esta propuesta, «dale, revisa los contenedores y arma el ADR». Después, sobre lo que más
  le preocupa: «las respuestas comunes que se demora en responder, para cotizaciones, correos y traspasos»; «dale,
  agrega las tres al ADR» (Decisiones 3, 4 y 5).
- **Autoridad superior:** Constitución:
  - «la salida del modelo no es confiable»;
  - «las escrituras requieren ejecución gobernada»;
  - invariante 5: el texto nunca sustituye una observación durable;
  - invariante 9: el kernel no decide la conversación por el agente;
  - invariante 14: toda primitiva nueva tiene owner, ciclo de vida, recuperación y evaluación;
  - «la evaluación va con la implementación».
- **Modifica:**
  - R4-J1E-R2.2 (`respond` termina el turno): después de la respuesta solo pueden correr las acciones que la misma
    decisión trae adjuntas. Sigue sin haber otra llamada al modelo, lectura ni segunda respuesta.
  - Protocolo de decisiones:
    - `respond` gana un campo opcional, `then`;
    - `propose_action` puede traer varias acciones en orden;
    - `propose_action`, `request_handoff` y `request_consultation` pueden traer la respuesta que sale si todo resulta;
    - `read_capability` puede pedir que se envíe el mensaje para el cliente que arma el owner.
- **Coordina con:** ADR-078 (próxima versión de Pesín). `desk.opportunity.record@3` y su `topic` pueden ir en `then`.
  El traspaso de un reclamo no puede ir ahí, porque Pesín le dice al cliente que ya lo pasó.
  Puede salir en un solo paso con `replyOnSuccess` (Decisión 4): el texto se envía solo si el traspaso quedó
  registrado.

## Contexto

Se midió el chat web de QA y de producción: desde que llega el mensaje hasta que R4 entrega la respuesta, sin datos
personales. Las cifras exactas quedan fuera de este repositorio público.

- **El tiempo de un turno es casi todo modelo.** Cada decisión es una llamada al modelo de algunos segundos, y un turno
  encadena de una a cinco antes de responder. La cola, las capabilities y la entrega suman menos de un segundo.
- **Parte de esas llamadas son anotaciones internas:** `sales.workspace.update` y `desk.opportunity.record`. En
  la muestra de QA fueron cerca de un cuarto de los pasos previos a la respuesta. El cliente espera una llamada completa
  por cada una, aunque su resultado nunca aparece en la respuesta.
- **Las preguntas desde una ficha empiezan leyendo esa ficha.** El navegador ya informa el producto abierto. Hoy llega
  como texto dentro del mensaje del visitante (`pageHint`), y el agente gasta una llamada en pedir la lectura del
  producto que el cliente está mirando.
- **Cotizar, enviar por correo y pasar a una persona son los turnos más largos.** Cada efecto es su propia llamada al
  modelo, y después viene otra llamada para escribir una respuesta que casi siempre es previsible:
  - cotizar con correo: crear, enviar, registrar y responder (cuatro llamadas);
  - presentar la oferta: leer la vista previa y responder con su `offerMessage` exacto (dos llamadas);
  - pasar a una persona: pedir el traspaso, registrar y responder (tres llamadas).
- **Respuesta cerrada.** `respond` termina el turno: la plataforma graba un `WAIT_FOR_INPUT` y no corre nada más. Por
  eso toda anotación tiene que ir antes de la respuesta.

Ya se aplicó, sin cambiar código: los workers y la entrega revisan cada 0,25 s en vez de cada 1 s, y el widget cada
0,5 s mientras R4 trabaja. Lo que queda no se arregla con hardware: son llamadas al modelo en serie.

## Decisión 1 — `respond` puede traer acciones para después de la respuesta

```json
{ "type": "respond", "content": "…", "then": [
  { "capabilityId": "sales.workspace.update", "arguments": { … }, "evidenceRefs": [ … ] },
  { "capabilityId": "desk.opportunity.record", "arguments": { … } }
] }
```

- **Forma.** `then` es opcional y trae a lo más 3 elementos. Cada elemento tiene la misma forma estricta que
  `propose_action`, sin `type`. Si un elemento es inválido, toda la decisión es inválida; la respuesta no sale a medias.
- **Solo capabilities declaradas para eso.** La definición del agente lista cuáles admite en `then` (`afterReply`). Una
  capability fuera de la lista invalida la decisión.
  - **Regla para declararla:** su resultado nunca se le cuenta al cliente en la misma respuesta. Son registros internos.
  - **Nunca entran:** una cotización, un correo, un traspaso o una consulta a una persona. La respuesta las anuncia, y
    el texto no puede adelantarse a la observación (invariante 5).
- **Mismo camino gobernado.** Cada elemento se persiste como propuesta y pasa por la política determinística. Se
  ejecuta con clave de la plataforma y deja recibo y observación, igual que un `propose_action`. Solo cambia el
  momento: después de grabar la respuesta, sin otra llamada al modelo.
- **Orden y cierre.**
  1. Se graba la respuesta, que pasa a la entrega.
  2. Se ejecutan los elementos de `then` en orden.
  3. La plataforma cierra el turno con su `WAIT_FOR_INPUT`, como hoy.
  - Si un elemento es rechazado o falla, queda su observación, y el agente la ve en el turno siguiente. No hay
    reintento con el modelo ni segunda respuesta.
- **Recuperación.** Los elementos son parte de la decisión grabada. Si el worker se cae entre la respuesta y el cierre,
  quien retoma la corrida ejecuta los pendientes antes de cerrar. Cada uno tiene su clave de idempotencia (paso de la
  respuesta + posición), así que nada se ejecuta dos veces.
- **Un mensaje nuevo del cliente** espera a que el turno se cierre, como hoy. Las anotaciones son escrituras locales de
  décimas de segundo, no llamadas al modelo.
- **Presupuestos.** Cada elemento cuenta contra el presupuesto de escrituras de la corrida. Si no queda presupuesto,
  se registra como rechazado (`budget_exhausted`); la respuesta ya salió.

## Decisión 2 — Lectura preparada desde el contexto de la entrada

- **Contexto estructurado.** El adaptador de un canal puede adjuntar a la entrada un contexto estructurado y validado,
  además del texto. Para la web: la página y la clave del producto abierto, armada solo con un enum y enteros, como
  `pageHint` hoy. El texto para el modelo no cambia.
- **Lectura declarada por el agente.** La definición declara a lo más una lectura preparada (`prepare`) por entrada:
  qué campo del contexto, qué read capability y cómo armar sus argumentos.
  - **Antes de la primera llamada al modelo del turno,** la plataforma ejecuta esa lectura con origen `platform`.
  - **Pasa por el mismo runtime que una lectura del modelo:** permiso, validación, presupuesto de lecturas y
    observación con su vigencia.
  - **Se omite** si ya hay una observación vigente con los mismos argumentos.
- **Lo que no hace.**
  - No decide la conversación: no responde, no escribe y no elige qué decir (invariante 9). Solo deja evidencia que el
    agente puede usar o ignorar.
  - El navegador no es autoridad: el contexto solo elige qué leer, y los datos vienen del owner (Catálogo), con su
    vigencia.
  - Si la lectura falla, el turno sigue como hoy, sin la observación.
- **Core no conoce productos.** El contrato de Core habla de «contexto de la entrada» y «lectura preparada». Qué campo
  y qué capability lo declara la definición de Sales: `catalog.get_product_context` con la clave del producto.

## Decisión 3 — Varias acciones en una decisión

```json
{ "type": "propose_action", "actions": [
  { "capabilityId": "quote.create", "arguments": { "previewId": "…" }, "evidenceRefs": [ … ] },
  { "capabilityId": "quote.email", "arguments": { "quoteNumber": { "$from": 0, "field": "quoteNumber" }, "email": "…" } }
] }
```

- **Forma.** `actions` reemplaza a `capabilityId`/`arguments` en la misma decisión (uno u otro, nunca los dos) y trae a
  lo más 3 elementos con la forma de hoy. Una decisión con un solo elemento equivale a la de hoy.
- **En orden, cada una gobernada.** Cada elemento es su propia propuesta, con política, clave de ejecución, recibo y
  observación. Una aprobación humana requerida detiene la secuencia en ese elemento, como hoy detiene la acción.
- **Se detiene en el primer problema.** Si un elemento es rechazado o falla, los siguientes no se ejecutan: quedan
  registrados como omitidos, con su motivo. El modelo ve todas las observaciones en su llamada siguiente.
- **Un argumento puede venir del resultado de un elemento anterior:** `{ "$from": i, "field": "…" }`.
  - La plataforma lo resuelve desde la salida validada del elemento `i`.
  - Solo se admiten campos que el esquema de salida de esa capability declara como referenciables.
  - Si el tipo no calza, el elemento se rechaza antes de ejecutarse.
  - El modelo nunca escribe un número de cotización que todavía no existe.
- **Presupuestos.** Cada elemento cuenta como una escritura. Una decisión con tres elementos gasta tres.

## Decisión 4 — La respuesta puede salir con el resultado

```json
{ "type": "request_handoff", "…": "…", "replyOnSuccess": "Te paso con una persona del equipo; te escribe por aquí." }
```

- **Dónde.** `replyOnSuccess` es opcional en `propose_action`, sea de una o de varias acciones, en `request_handoff` y
  en `request_consultation`.
- **Qué hace.**
  - **Si todo resulta,** la plataforma graba ese texto como la respuesta del turno, exactamente como lo escribió el
    modelo, y cierra el turno. «Resulta» significa: todas las acciones con recibo exitoso, o el traspaso o la consulta
    registrados.
  - **Si algo falla, es rechazado o queda esperando aprobación,** el texto se descarta sin enviarse. El modelo recibe
    una llamada normal con las observaciones.
- **El texto no puede adelantarse al resultado (invariante 5).**
  - Solo las capabilities que la definición declara en `replyOnSuccess` lo admiten, además del traspaso y la consulta.
    En una secuencia manda la última acción, sin contar los registros de `afterReply` que la cierran: el modelo a veces
    deja su registro al final en vez de en `then`. El texto sigue saliendo solo si todas resultaron. (Agregado el
    2026-12-22: ese rechazo, repetido dos veces, dejaba al cliente con un error justo al aceptar su cotización.)
  - La regla para declararlas: el resultado se resume en «sí, se hizo» y la respuesta no necesita ningún dato que solo
    trae el resultado. Ejemplos: «te la envié a tu correo», «te paso con una persona».
  - La respuesta de una cotización recién creada necesita el número y los totales que trae el resultado, así que
    `quote.create` no lo admite sola. En una secuencia, el texto solo puede citar datos que el modelo ya tiene por
    observaciones anteriores.
- **Igual que una respuesta.** El texto pasa a la entrega como cualquier `respond`. Si la decisión trae además `then`
  (Decisión 1), esas anotaciones corren después.

## Decisión 5 — La oferta de la vista previa sale tal como la arma el owner

- **Por qué no se salta la vista previa.** Se evaluó crear la cotización sin vista previa, y se descartó. La vista
  previa es la oferta exacta que el cliente confirma antes de emitir. La emisión rechaza una oferta que no se presentó
  tal cual (`offer_not_presented`, `preview_stale`). Es el control que evita emitir con un precio que el cliente no vio.
- **Lo que sí se ahorra.** Hoy el agente lee la vista previa y, en otra llamada, copia su `offerMessage` exacto como
  respuesta. Ese texto lo escribe el owner (Quote), no el modelo.
- **Decisión.** `read_capability` gana un campo opcional, `replyWith`, con el nombre de un campo de la salida.
  - Solo se admite si el esquema de la capability declara ese campo como mensaje para el cliente.
  - **Si la lectura resulta y trae ese campo,** la plataforma lo graba como la respuesta del turno, sin cambiar nada, y
    cierra el turno. Es el mismo texto que hoy el modelo debe copiar sin cambios, así que el control de oferta
    presentada sigue igual.
  - **Si la lectura falla o no trae el mensaje** (por ejemplo, la oferta está bloqueada), no se envía nada y el modelo
    recibe una llamada normal.
- **Sales:** `quote.preview` declara `offerMessage` como mensaje para el cliente.

## Decisión 6 — Sales: qué usa de cada cosa

- **`afterReply` del perfil web:** `sales.workspace.update` y `desk.opportunity.record`, incluida la `@3` de ADR-078.
  `request_handoff` y `request_consultation` no son capabilities y no pueden ir en `then`.
- **La definición dice:** las anotaciones van en `then` de la respuesta, no antes. Solo van antes cuando su
  observación cambia lo que se responde (no se conoce un caso hoy).
- **Lectura preparada en la web:** en una ficha, `catalog.get_product_context` del producto (y su variante) abierto.
- **Acciones agrupadas:** `quote.create` seguida de `quote.email` cuando el cliente ya dio su correo. `quote.email` toma
  el número desde `quote.create` (`$from`). `quote.create` declara `quoteNumber` como referenciable.
- **Respuesta con el resultado (`replyOnSuccess`):**
  - lo admite `quote.email`, sola o al final de una secuencia;
  - siempre lo admiten el traspaso y la consulta a una persona;
  - el traspaso de un reclamo de ADR-078 sale así: un paso, y el texto solo sale si el traspaso quedó registrado.
- **Oferta tal cual (`replyWith`):** `quote.preview` con `offerMessage`.
- **Turnos de cotización resultantes:**

| Turno | Hoy | Con este ADR |
|---|---|---|
| Presentar la oferta | leer la vista previa → responder | leer la vista previa con `replyWith` (una llamada) |
| Confirmar y enviar por correo | crear → enviar → registrar → responder | crear + enviar (una llamada) → responder, con el registro en `then` |
| Pasar a una persona | traspaso → registrar → responder | traspaso con `replyOnSuccess` y el registro en `then` (una llamada) |

- **WhatsApp** no tiene contexto de página. Usa las Decisiones 1, 3, 4 y 5 en la versión del carril que se active
  después de la web.

## Decisión 7 — Qué no entra

- **Mostrar la respuesta mientras se escribe.** Requiere streaming desde el proveedor hasta el widget. Es otro ADR.
- **Despertar por evento en vez de sondeo** (aviso de la base al worker y del servidor del chat al widget). Es un
  cambio de plataforma aparte, sin efecto en el protocolo.
- **Menos razonamiento en los pasos internos o un modelo menor para decidir lecturas.** Necesita evaluación de calidad
  propia.
- **Saltar la vista previa.** Descartado en la Decisión 5.
- **Que Quote arme también el mensaje de la cotización emitida,** para que `quote.create` admita `replyWith` y la
  confirmación quede en una sola llamada. Necesita un cambio en el contrato de Quote. Se evalúa cuando esta fase esté
  medida.

## Fases

| Fase | Qué | Repositorio | Estado |
|---|---|---|---|
| F0 | Este ADR aceptado | R4 | Hecho (2026-12-04) |
| F1 | Core: protocolo, parser, kernel y recuperación de `then`, `actions`, `$from`, `replyOnSuccess`, `replyWith` y la lectura preparada. Todo apagado por agente mientras la definición no lo declare | R4 | Pendiente |
| F2 | Sales web: lo de la Decisión 6, en la versión web que siga a la de ADR-078, con su texto | R4 | Pendiente |
| F3 | Sales carril (WhatsApp): lo mismo, sin lectura preparada | R4 | Pendiente |
| F4 | Medir de nuevo, con la misma consulta del contexto | — | Pendiente |

Sin migración de esquema prevista. Todo viaja dentro de la decisión grabada, y las propuestas, ejecuciones y
observaciones usan las tablas actuales. Si F1 muestra que hace falta una columna (por ejemplo, para la clave de
idempotencia), se agrega con su migración en la misma fase.

## Evaluación (va con cada fase)

- **F1, contrato y unitarias:**
  - `then` inválido o con una capability no declarada invalida la decisión completa;
  - los elementos pasan por la política y dejan recibo;
  - ninguna llamada al modelo sigue a la respuesta;
  - caída entre la respuesta y el cierre: el pendiente se ejecuta una sola vez;
  - lectura preparada omitida con evidencia vigente, y sin efecto si falla;
  - `actions`:
    - se detiene en el primer rechazo y marca los demás como omitidos;
    - `$from` a un campo no referenciable o de otro tipo se rechaza antes de ejecutar;
    - una aprobación requerida detiene la secuencia;
  - `replyOnSuccess`:
    - el texto sale solo si todo resultó;
    - con un fallo, un rechazo o una espera de aprobación no sale nada y hay otra llamada al modelo;
    - una capability no declarada invalida la decisión;
  - `replyWith`:
    - envía el campo sin cambiar un byte;
    - si falta el campo o falla la lectura, no envía nada;
    - un campo no declarado como mensaje invalida la decisión;
  - un agente que no declara nada de esto se comporta igual que hoy, byte a byte.
- **F2/F3, Sales:** el examen de comportamiento de ADR-078 sobre la versión nueva y su base, más casos de cotización.
  - Las oportunidades se siguen registrando con la misma tasa y clasificación.
  - Ninguna respuesta anuncia algo que no ocurrió.
  - Las preguntas desde una ficha se responden sin pedir la lectura del producto abierto.
  - Cotización completa: oferta, confirmación, emisión y correo. El control de oferta presentada sigue rechazando una
    oferta cambiada.
  - Traspaso y consulta con su texto. Un traspaso que falla no deja al cliente con un «te paso» falso.
- **F4:** llamadas al modelo antes de la respuesta por turno y tiempo hasta la respuesta, antes y después, en QA. Se
  mide por tipo de turno: pregunta simple, desde una ficha, oferta, confirmación con correo y traspaso.

## Consecuencias

- **Los turnos largos se acortan:**
  - el cliente deja de esperar las anotaciones;
  - presentar una oferta y pasar a una persona toman una llamada al modelo;
  - confirmar una cotización con correo toma dos llamadas en vez de cuatro.
- **Menos tokens, no más.** Las anotaciones, los efectos agrupados y las respuestas previsibles se escriben en la misma
  decisión.
- **El agente no ve en el mismo turno el resultado de lo que va en `then`.** Lo ve en el siguiente. Por eso ahí solo
  entran registros internos.
- **El protocolo crece.** Un modelo que no usa los campos nuevos sigue funcionando igual. Las definiciones nuevas deben
  explicar cuándo usarlos, y el examen debe cubrirlos.
- **La respuesta ya no es siempre lo último que hace la corrida, ni siempre una decisión `respond`.** Las herramientas
  que leen las corridas (consola, examen, mediciones) deben buscar la respuesta del turno por su registro de salida, no
  por el tipo de decisión ni por la posición.
