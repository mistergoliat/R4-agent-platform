# ADR-070 — Retención de 12 meses de las conversaciones del chat web

- **Identificador:** `R4-RET-01`
- **Estado:** **Propuesto.** El plazo lo decidió el owner el 2026-11-30. Este ADR propone cómo cumplirlo. Construirlo y desplegarlo necesitan su propia autorización.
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
- **Dónde queda el texto de una conversación web.** Lo leí en las migraciones y en `thread()` de `production-store.ts`.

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

1. Las conversaciones del **chat web** se guardan **12 meses desde el último mensaje**. Después se eliminan o se anonimizan.

## Decisión técnica (propuesta)

### D1 — Qué es «12 meses desde el último mensaje»

- **La unidad es la conversación:** el par `(channel, conversation_key)` con todos sus bindings y tareas. El navegador recuerda la conversación 7 días (ADR-057 D1); después es otra conversación.
- **Último mensaje:** el mayor entre `last_inbound_at` (o `created_at`) de sus bindings y `created_at` de sus `outbound_messages`. Una respuesta de un operador también cuenta.
- **Vence** cuando ese momento tiene más de 12 meses, todos sus bindings están cerrados (`closed_at`) y no hay un `human_requests` abierto. Una derivación abierta nunca se toca.

### D2 — Anonimizar en el lugar, no borrar filas

- **Por qué no borrar:** borrar filas rompería las llaves foráneas y la auditoría, y obligaría a abrir todos los triggers. Anonimizar conserva la forma del registro: ids, tiempos, estados, capacidades usadas, resultados, hashes, tokens y costos.
- **Qué se conserva:** la consola sigue contando conversaciones, el embudo, las lecturas repetidas, los finales, las valoraciones (`value`) y los costos de esas conversaciones.
- **Qué se reemplaza:** el texto y los datos de las columnas de la tabla del Contexto (filas marcadas «sí» y «no»), por un marcador fijo `{"redacted":"retention"}`. Las columnas de texto quedan en `null` donde la columna lo permite, o en `[borrado]` donde es obligatoria. Al leer, `thread()` muestra esa entrada sin texto.
- **El hash se conserva.** `content_sha256` y `content_hash` sirven a la idempotencia. Son hashes del mensaje completo, no de un dato suelto.

### D3 — Una excepción acotada en los triggers

- **Una migración aditiva** cambia las funciones de los triggers protegidos. Solo aceptan un `UPDATE` cuando la transacción hizo `set local r4.redaction = 'retention'`, y solo sobre las columnas de contenido de la tabla de D2.
- **Siempre rechazado:** el `DELETE`, y cualquier cambio a ids, tiempos, estados o hashes.
- **Marca en la conversación:** `channel_conversation_bindings` gana la columna `redacted_at`, que pasa de `null` a un valor una sola vez. Es la marca de «ya anonimizada» y la evidencia del borrado.

### D4 — Cómo corre

- **Dónde:** dentro del gateway web, igual que la purga de transcripciones (ADR-069 D4): un temporizador diario, idempotente aunque corran varios gateways.
- **Lotes:** 100 conversaciones por transacción y hasta 20 lotes por día. El primer día con datos vencidos será el más grande. Cada lote busca con `redacted_at is null`.
- **Modo** `R4_RETENTION_MODE`:
  - `off`, por defecto;
  - `dry_run`: solo cuenta y registra cuántas conversaciones y filas tocaría, por tabla;
  - `on`.
  
  El primer encendido en producción va primero en `dry_run`, y el owner mira las cuentas.
- **Auditoría:** una línea de log por lote con las cuentas por tabla, y `redacted_at` en cada binding. No hay tabla nueva.
- **Canales:** solo `channel = 'web'`.

### D5 — Pedidos del titular antes de los 12 meses

- **El pedido:** el cliente escribe a postventa@pesaschile.cl, según la política de privacidad.
- **Encontrar la conversación:** el chat web es anónimo, así que un operador la busca con lo que el cliente aporte: número de cotización, correo que dio o fecha.
- **Ejecutarlo:** el operador ejecuta la misma anonimización para esa conversación con un comando del worker, por ejemplo `production:retention:redact --task <id>`. Lo hace después de que se cierre cualquier derivación abierta.
- **En la consola:** un botón queda para después y pasa primero por el lienzo.

### D6 — Lo que este trabajo no toca

- **Copias para entrenar modelos.** Solo existirán con el consentimiento opcional que está en revisión, y se arman ya anonimizadas. No tienen datos personales y quedan fuera de este borrado.
- **El desk** (ADR-062) guarda sus propios contactos (`contacts.display_name`, `contact_keys` con teléfono, correo y RUT), los resúmenes de oportunidades y sus eventos. Su retención la implementa el desk. La retención de oportunidades perdidas sigue abierta en ADR-062.
- **Fuera del alcance de R4:**
  - las cotizaciones en el servicio de Cotizaciones (cliente y PDF);
  - los correos enviados desde Gmail;
  - lo que retenga OpenAI, que depende del contrato (decisión del owner, en el documento de privacidad);
  - las tablas de la tienda: ADR-059 las dejó sin datos personales.

## Pendiente y NOT_RUN

- **NOT_RUN:**
  - toda la implementación;
  - medir en producción cuántas conversaciones y filas vencerían;
  - revisar que los logs de los procesos no guarden texto de mensajes.
- **Decisión del owner:** si WhatsApp sigue la misma regla. Este ADR no lo decide.
- **Respaldos:** los respaldos de la base guardan los datos hasta que rotan. Falta fijar la rotación; se propone que ningún respaldo pase de 35 días.
