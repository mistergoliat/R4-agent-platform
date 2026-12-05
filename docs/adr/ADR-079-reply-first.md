# ADR-079 — Responder primero: anotaciones después de la respuesta y lectura preparada de la página

- **Identificador:** `R4-CORE-REPLY-FIRST-01`
- **Estado:** **Propuesto.** Solo diseño. Ninguna fase está autorizada; cada una necesita la palabra explícita del
  owner.
- **Fecha:** 2026-12-04.
- **Mandato:** owner, 2026-12-04, sobre el chat web: «todavía siento que se demora mucho en responder»; «optimicemos todo
  sin tocar el módulo»; y, sobre esta propuesta, «dale, revisa los contenedores y arma el ADR».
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
  - Protocolo de decisiones: `respond` gana un campo opcional, `then`.
- **Coordina con:** ADR-078 (próxima versión de Pesín). `desk.opportunity.record@3` y su `topic` pueden ir en `then`.
  El traspaso de un reclamo no puede ir ahí, porque Pesín le dice al cliente que ya lo pasó.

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

## Decisión 3 — Sales: qué va en `then` y qué se prepara

- **`afterReply` del perfil web:** `sales.workspace.update` y `desk.opportunity.record`, incluida la `@3` de ADR-078.
  `request_handoff` y `request_consultation` no son capabilities y no pueden ir en `then`.
- **La definición dice:** las anotaciones van en `then` de la respuesta, no antes. Solo van antes cuando su
  observación cambia lo que se responde (no se conoce un caso hoy).
- **Lectura preparada en la web:** en una ficha, `catalog.get_product_context` del producto (y su variante) abierto.
- **WhatsApp** no tiene contexto de página. Usa solo la Decisión 1, en la versión del carril que se active después de
  la web.

## Decisión 4 — Qué no entra

- **Mostrar la respuesta mientras se escribe.** Requiere streaming desde el proveedor hasta el widget. Es otro ADR.
- **Despertar por evento en vez de sondeo** (aviso de la base al worker y del servidor del chat al widget). Es un
  cambio de plataforma aparte, sin efecto en el protocolo.
- **Menos razonamiento en los pasos internos o un modelo menor para decidir lecturas.** Necesita evaluación de calidad
  propia.

## Fases

| Fase | Qué | Repositorio | Estado |
|---|---|---|---|
| F0 | Este ADR aceptado | R4 | Pendiente |
| F1 | Core: `then` en `respond` (protocolo, parser, kernel, recuperación) y lectura preparada, apagadas por agente mientras la definición no las declare | R4 | Pendiente |
| F2 | Sales web: `afterReply` y `prepare` en la versión web que siga a la de ADR-078, con su texto | R4 | Pendiente |
| F3 | Sales carril (WhatsApp): solo `then` | R4 | Pendiente |
| F4 | Medir de nuevo, con la misma consulta del contexto | — | Pendiente |

Sin migración de esquema: `then` viaja dentro de la decisión grabada, y las propuestas, ejecuciones y observaciones
usan las tablas actuales. Si F1 muestra que hace falta una columna (por ejemplo, para la clave de idempotencia), se
agrega con su migración en la misma fase.

## Evaluación (va con cada fase)

- **F1, contrato y unitarias:**
  - `then` inválido o con una capability no declarada invalida la decisión completa;
  - los elementos pasan por la política y dejan recibo;
  - ninguna llamada al modelo sigue a la respuesta;
  - caída entre la respuesta y el cierre: el pendiente se ejecuta una sola vez;
  - lectura preparada omitida con evidencia vigente, y sin efecto si falla;
  - un agente sin `afterReply` ni `prepare` se comporta igual que hoy, byte a byte.
- **F2/F3, Sales:** el examen de comportamiento de ADR-078 sobre la versión nueva y su base.
  - Las oportunidades se siguen registrando con la misma tasa y clasificación.
  - Ninguna respuesta anuncia una anotación.
  - Las preguntas desde una ficha se responden sin pedir la lectura del producto abierto.
- **F4:** llamadas al modelo antes de la respuesta por turno y tiempo hasta la respuesta, antes y después, en QA.

## Consecuencias

- **El cliente deja de esperar las anotaciones.** Un turno con anotaciones ahorra una o dos llamadas al modelo, y una
  pregunta desde una ficha ahorra la lectura inicial.
- **Las anotaciones no cuestan más.** Se escriben en la misma decisión que la respuesta: menos llamadas y menos tokens
  que hoy.
- **El agente no ve el resultado de la anotación en el mismo turno.** Lo ve en el siguiente. Por eso solo entran
  registros internos.
- **La respuesta ya no es lo último que hace la corrida.** Las herramientas que leen las corridas (consola, examen,
  mediciones) deben ordenar por paso, no asumir que `respond` es el último.
