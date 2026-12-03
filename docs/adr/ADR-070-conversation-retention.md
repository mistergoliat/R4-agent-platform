# ADR-070 — Retención de 12 meses de las conversaciones, en todos los canales

- **Identificador:** `R4-RET-01`
- **Estado:** **Propuesto.** El plazo, los canales y los respaldos los decidió el owner el 2026-11-30. Este ADR propone cómo cumplirlo. Construirlo y desplegarlo necesitan su propia autorización.
- **Fecha:** 2026-11-30
- **Mandato:** owner, 2026-11-30: «12 meses está bien», sobre el borrador de términos y privacidad del chat web que revisará el PM. El texto que se publicará dice: «Guardamos las conversaciones por 12 meses desde el último mensaje, y después las eliminamos o anonimizamos».
- **Autoridad superior:**
  - AGENTS.md: el estado durable sobrevive a reinicios y toda escritura es gobernada.
  - ADR-046 y ADR-057: el canal web.
  - ADR-059: la evidencia de atribución no lleva datos personales.
  - ADR-062: el CRM del desk y su retención pendiente.
  - ADR-067: la valoración del cliente.
  - ADR-069 D4: el primer borrado periódico de R4 (transcripciones, 30 días).

## Contexto

- Hoy R4 no borra nada de una conversación. Casi todo el registro es solo de agregado a propósito: auditoría, idempotencia y recuperación dependen de que una fila no cambie. Lo protegen triggers que rechazan `UPDATE` y `DELETE` en `memory_entries`, `context_snapshots`, `observations`, `action_*`, `policy_decisions`, `task_inputs`, `temporal_events`, `human_requests` y las tablas `sales.quote_*`. La única excepción es `session_transcripts`, que ADR-069 dejó borrable.
- **Dónde queda el texto de una conversación.** Es igual en todos los canales. Lo leí en las migraciones y en `thread()` de `production-store.ts`.

| Dato | Tabla y columna | Protegida |
| --- | --- | --- |
| Mensajes del cliente | `memory_entries.content` (vía `task_inputs`) | Sí |
| Respuestas de Pesín | `agent_run_steps.decision` (`content` y argumentos de lectura) | No |
| Mensajes de operador y del agente al canal | `outbound_messages.body`, `resolution_note` | No |
| La conversación completa enviada al modelo | `context_snapshots.compiled_context` | Sí |
| Resultados de lecturas (comuna, despacho) | `observations.payload` | Sí |
| Datos de escrituras (correo de `quote.email`, cliente de la cotización) | `action_proposals.arguments`, `action_executions.validated_arguments` y `trusted_context`, `action_execution_attempts.detail`, `action_receipts.result` y `error_details` | Sí |
| Cliente de la cotización (nombre, RUT, correo, teléfono) | `sales.quote_v2_requests.request`, `sales.quote_autonomous_decisions.snapshot` y `quote_request` | Sí |
| Texto de la tarea y su resultado | `agent_tasks.input` y `result`, `agent_runs.result`, `goals.description` | No (`goals` no se borra) |
| Datos de derivaciones | `human_requests.payload`, `temporal_events.data` | Sí |
| Comentario de la valoración | `customer_feedback.comment` | No |
| Texto entrante crudo | `inbound_events.content` | Ya se vacía al asentarse |

- **Sin datos personales, y se conservan:**
  - `channel_conversation_bindings`: en la web, `recipient_ref` es la referencia opaca de la sesión y `conversation_key` un hash;
  - `contact_opt_outs` y `contact_decisions`: claves hash, y un «no me contacten» debe sobrevivir;
  - `sales.quote_intent_evidence` y `sales.purchase_act_evidence`: solo ids y SHA-256;
  - la evidencia de ADR-059.

## Decisión del owner (2026-11-30)

1. Las conversaciones se guardan **12 meses desde el último mensaje**. Después se eliminan o se anonimizan.
2. **Rige para todos los canales:** chat web, WhatsApp (con sus llamadas), Instagram y Facebook. Owner: «WhatsApp usa la misma regla, todos los canales en realidad».
3. **Rige también para las copias fuera de R4:** el desk, el servicio de Cotizaciones y los correos enviados. Cada sistema lo implementa en su repositorio.
4. **Respaldos semanales** de la base, en S3. S3 todavía no está habilitado.

## Decisión técnica (propuesta)

### D1 — Qué es «12 meses desde el último mensaje»

- **La unidad es la conversación:** el par `(channel, conversation_key)` con todos sus bindings y tareas. En la web, el navegador recuerda la conversación 7 días (ADR-057 D1) y después es otra. En WhatsApp, Instagram y Facebook la conversación sigue mientras el cliente siga escribiendo: un cliente que escribe cada pocos meses nunca llega a los 12 meses, como dice la regla.
- **Último mensaje:** el mayor entre `last_inbound_at` (o `created_at`) de sus bindings y `created_at` de sus `outbound_messages`. Una respuesta de un operador también cuenta.
- **Vence** cuando ese momento tiene más de 12 meses, todos sus bindings están cerrados (`closed_at`) y no hay un `human_requests` abierto. Una derivación abierta nunca se toca.

### D2 — Anonimizar en el lugar, no borrar filas

- **Por qué no borrar:** borrar filas rompería las llaves foráneas y la auditoría, y obligaría a abrir todos los triggers. Anonimizar conserva la forma del registro: ids, tiempos, estados, capacidades usadas, resultados, hashes, tokens y costos.
- **Qué se conserva:** la consola sigue contando conversaciones, el embudo, las lecturas repetidas, los finales, las valoraciones (`value`) y los costos de esas conversaciones.
- **Qué se reemplaza:** el texto y los datos de las columnas de la tabla del Contexto (filas marcadas «sí» y «no»), por un marcador fijo `{"redacted":"retention"}`. Las columnas de texto quedan en `null` donde la columna lo permite, o en `[borrado]` donde es obligatoria. Al leer, `thread()` muestra esa entrada sin texto.
- **El hash se conserva.** `content_sha256` y `content_hash` sirven a la idempotencia. Son hashes del mensaje completo, no de un dato suelto.
- **El número del cliente.** En WhatsApp, `recipient_ref` del binding es el teléfono (en la web es una referencia opaca). Al vencer se reemplaza por su hash, como las claves de `contact_opt_outs`. Si el cliente vuelve a escribir, abre una conversación nueva. La implementación debe verificar que un binding anonimizado nunca se reutilice para enviar.

### D3 — Una excepción acotada en los triggers

- **Una migración aditiva** cambia las funciones de los triggers protegidos. Solo aceptan un `UPDATE` cuando la transacción hizo `set local r4.redaction = 'retention'`, y solo sobre las columnas de contenido de la tabla de D2.
- **Siempre rechazado:** el `DELETE`, y cualquier cambio a ids, tiempos, estados o hashes.
- **Marca en la conversación:** `channel_conversation_bindings` gana la columna `redacted_at`, que pasa de `null` a un valor una sola vez. Es la marca de «ya anonimizada» y la evidencia del borrado.

### D4 — Cómo corre

- **Dónde:** un temporizador diario en un solo proceso de producción, igual que la purga de transcripciones (ADR-069 D4). Es idempotente aunque corra en varios procesos a la vez, así que da lo mismo cuál lo lleve.
- **Lotes:** 100 conversaciones por transacción y hasta 20 lotes por día. El primer día con datos vencidos será el más grande. Cada lote busca con `redacted_at is null`.
- **Modo** `R4_RETENTION_MODE`:
  - `off`, por defecto;
  - `dry_run`: solo cuenta y registra cuántas conversaciones y filas tocaría, por tabla;
  - `on`.
  
  El primer encendido en producción va primero en `dry_run`, y el owner mira las cuentas.
- **Auditoría:** una línea de log por lote con las cuentas por tabla, y `redacted_at` en cada binding. No hay tabla nueva.
- **Canales:** todos. El primer encendido puede ir canal por canal (`R4_RETENTION_CHANNELS`, por defecto todos) para mirar las cuentas de cada uno en `dry_run`.

### D5 — Pedidos del titular antes de los 12 meses

- **El pedido:** el cliente escribe a postventa@pesaschile.cl, según la política de privacidad.
- **Encontrar la conversación:** el chat web es anónimo, así que un operador la busca con lo que el cliente aporte: número de cotización, correo que dio o fecha.
- **Ejecutarlo:** el operador ejecuta la misma anonimización para esa conversación con un comando del worker, por ejemplo `production:retention:redact --task <id>`. Lo hace después de que se cierre cualquier derivación abierta.
- **En la consola:** un botón queda para después y pasa primero por el lienzo.

### D6 — Lo que este trabajo no toca

- **Copias para entrenar modelos.** Solo existirán con el consentimiento opcional que está en revisión, y se arman ya anonimizadas. No tienen datos personales y quedan fuera de este borrado.
- **Otros sistemas: la misma regla, implementada en cada uno** (decisión 3 del owner):
  - el desk (ADR-062): sus contactos (`contacts.display_name`, `contact_keys` con teléfono, correo y RUT), los resúmenes de oportunidades y sus eventos. Esto cierra también la retención de oportunidades perdidas que ADR-062 dejó abierta;
  - el servicio de Cotizaciones: el cliente y el PDF de cada cotización;
  - los correos de cotización enviados desde Gmail.
- **Fuera de este borrado:**
  - lo que retenga OpenAI, que depende del contrato (decisión del owner, en el documento de privacidad);
  - las tablas de la tienda: ADR-059 las dejó sin datos personales.

## Pendiente y NOT_RUN

- **NOT_RUN:**
  - toda la implementación;
  - medir en producción cuántas conversaciones y filas vencerían;
  - revisar que los logs de los procesos no guarden texto de mensajes.
- **Respaldos:** un respaldo guarda los datos tal como estaban, incluso lo que después se anonimizó.
  - **Propuesta:** respaldo semanal a S3, conservando las 4 últimas copias. Así lo anonimizado desaparece de los respaldos en unas 5 semanas.
  - **Mientras S3 no esté habilitado:** los respaldos que se sacan antes de cada despliegue quedan en el disco del servidor, también con datos de clientes. Mientras tanto, se conservan solo los de las últimas 4 semanas.
  - **Pendiente:** cuántas copias conservar (el owner) y habilitar S3.
