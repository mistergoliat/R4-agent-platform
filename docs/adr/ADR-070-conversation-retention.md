# ADR-070 — Retención de 12 meses de las conversaciones, en todos los canales

- **Identificador:** `R4-RET-01`
- **Estado:** **Aceptado e implementado en este repositorio, apagado por defecto** (`R4_RETENTION_MODE=off`). Encenderlo en producción (primero `dry_run`) es una decisión de despliegue aparte.
- **Fechas:** propuesto 2026-11-30; decisiones del owner 2026-11-30 y 2026-12-03; implementado 2026-12-03.
- **Mandato:** owner, 2026-11-30: «12 meses está bien», sobre el borrador de términos y privacidad del chat web. El texto publicado dice: «Guardamos las conversaciones por 12 meses desde el último mensaje, y después las eliminamos o anonimizamos».
- **Autoridad superior:**
  - AGENTS.md: el estado durable sobrevive a reinicios y toda escritura es gobernada.
  - ADR-046 y ADR-057: el canal web.
  - ADR-059: la evidencia de atribución no lleva datos personales.
  - ADR-062: el CRM del desk y su retención pendiente.
  - ADR-067: la valoración del cliente.
  - ADR-069 D4: el primer borrado periódico de R4 (transcripciones, 30 días).

## Contexto

- Hasta ahora R4 no borraba nada de una conversación. Casi todo el registro es solo de agregado a propósito: auditoría, idempotencia y recuperación dependen de que una fila no cambie. Lo protegen triggers que rechazan `UPDATE` y `DELETE`. La única excepción es `session_transcripts`, que ADR-069 dejó borrable.
- **Dónde queda el texto de un cliente.** Es igual en todos los canales. Lo leí en todas las migraciones (Core y Sales), en `thread()` de `production-store.ts`, en el ingreso de canales y en las lecturas de la consola. La tabla de D2 es la lista completa.
- **Sin datos personales, y se conservan tal cual:**
  - `task_inputs`, `agent_task_transitions`, `task_waits`, `schedules`, `task_terminal_intents`: ids, claves del proveedor, hashes y códigos;
  - `context_snapshot_items`: ids de las fuentes y decisiones de compilación, sin texto;
  - `policy_decisions`: reglas y mensajes del motor de políticas, sin datos del cliente;
  - `outbound_delivery_attempts` y `outbound_delivery_events`: estados del proveedor;
  - `contact_opt_outs`, `contact_bridge_codes` y `contact_decisions` (salvo su texto): claves hash, y un «no me contacten» debe sobrevivir;
  - `sales.conversations` (solo el canal), `sales.quote_references`, `sales.quote_v2_sends`, `sales.quote_v2_acceptances`, `sales.quote_v2_issued`, `sales.quote_intent_evidence`, `sales.checkout_*` y `sales.purchase_act_evidence`: ids, números, montos y SHA-256;
  - la evidencia de ADR-059.
- **Fuera de las conversaciones:** `incident_triage*`, `knowledge_entries*`, `agent_drafts*`, `artifact_*` y el esquema del grafo no guardan texto de clientes. El esquema `identity_verification` guarda el código cifrado y lo borra solo al cerrarse.

## Decisiones del owner

1. **2026-11-30.** Las conversaciones se guardan **12 meses desde el último mensaje**.
2. **2026-11-30.** **Rige para todos los canales:** chat web, WhatsApp (con las transcripciones de sus llamadas), Instagram y Facebook.
3. **2026-11-30.** **Rige también para las copias fuera de R4:** el desk, el servicio de Cotizaciones y el buzón que envía las cotizaciones. Cada sistema lo implementa en su repositorio.
4. **2026-12-03.** **Anonimizar en el lugar, nunca borrar filas.** Las métricas deben sobrevivir: fechas, versiones, cantidad de mensajes, finales, ventas y costos.
5. **2026-12-03.** El job es configurable por canal (`R4_RETENTION_CHANNELS`) y por modo (`R4_RETENTION_MODE`: `off`, `dry_run` u `on`; por defecto `off`).
6. **2026-12-03.** Los pedidos del titular (acceso o supresión) rigen desde el día 1, con un comando.
7. **2026-12-03.** El texto libre de `contact_links` (su motivo) también se anonimiza.
8. **2026-12-03.** Los respaldos, los logs y las copias fuera de R4 siguen las reglas de operación de D6.
9. **2026-12-03.** **Consentimiento para entrenar:** el texto de consentimiento del chat web dice ahora que la conversación puede usarse, anonimizada, para mejorar el asistente. Toda exportación futura para entrenar usa solo datos anonimizados. No se construye ninguna exportación ahora.

## Decisión técnica

### D1 — Qué es «12 meses desde el último mensaje»

- **La unidad es la conversación:** el par `(channel, conversation_key)` con todos sus bindings y tareas.
  - En la web, el navegador recuerda la conversación 7 días (ADR-057 D1) y después es otra.
  - En WhatsApp, Instagram y Facebook la conversación sigue mientras el cliente siga escribiendo. Un cliente que escribe cada pocos meses nunca llega a los 12 meses, como dice la regla.
- **Último mensaje:** el mayor entre `last_inbound_at` (o `created_at`) de sus bindings y `created_at` de sus `outbound_messages`. Una respuesta de un operador también cuenta.
- **Vence** cuando ese momento tiene más de 12 meses y además:
  - todos sus bindings están cerrados;
  - no hay un `human_requests` abierto (`requested` o `active`): una derivación abierta nunca se toca;
  - no queda un mensaje por enviar (`pending`, `dispatching` o `unknown`);
  - no hay un entrante en curso (`inbound_events.status = 'received'`).
- **Si el cliente vuelve** después de anonimizada, abre un binding nuevo con la misma clave. Ese binding y sus tareas siguen su propio plazo. Lo ya anonimizado no se vuelve a tocar (`redacted_at`).

### D2 — Anonimizar en el lugar: qué se reemplaza

- **Por qué no borrar:** borrar filas rompería las llaves foráneas y la auditoría, y obligaría a abrir todos los triggers. Anonimizar conserva la forma del registro: ids, tiempos, estados, capacidades usadas, resultados, hashes, tokens y costos.
- **Los reemplazos:**
  - un JSON pasa a `{"redacted":"retention"}`, y conserva solo las claves estructurales que indica la tabla;
  - un texto obligatorio pasa a `[borrado]`, y uno opcional a `null`;
  - un arreglo JSON obligatorio pasa a `[]`.
- **Lo que se reemplaza, tabla por tabla.** La lista vive en el código (`CORE_REDACTED_COLUMNS` y `SALES_RETENTION.columns`). Un test verifica que nada más cambia.

| Tabla | Columnas | Qué guardaba | Queda |
| --- | --- | --- | --- |
| `memory_entries` | `content` | mensajes del cliente, resúmenes derivados | marcador |
| `agent_run_steps` | `decision` | respuestas del agente, argumentos de lecturas | marcador + `type`, `capabilityId`, `capabilityVersion` |
| `context_snapshots` | `compiled_context` | la conversación enviada al modelo | marcador |
| `observations` | `payload`, `error_message`, `error_details` | resultados de lecturas | marcador + `status`; `[borrado]`; `null` |
| `action_proposals` | `arguments` | datos de escrituras (correo, cliente) | marcador |
| `action_executions` | `validated_arguments`, `trusted_context` | lo mismo, validado | marcador |
| `action_execution_attempts` | `detail` | detalle del intento | marcador |
| `action_receipts` | `result`, `error_message`, `error_details` | respuesta del sistema dueño | marcador; `[borrado]`; `null` |
| `human_requests` | `payload` | consultas y resúmenes de derivación | marcador + `initiatedBy`, `blocking`, `capabilityId`, `capabilityVersion`, `policyDecisionId` |
| `temporal_events` | `data` | respuestas del equipo, notas | marcador + `initiatedBy`, `requestId`, `stepId`, `inputIds` |
| `goals` (solo `origin = 'agent'`) | `description`, `success_criteria` | metas que redactó el agente | `[borrado]`; `{}` |
| `goal_transitions` (metas del agente) | `state` | copia de la meta | sin `description` ni `success_criteria`, + marcador |
| `agent_tasks` | `result` | resumen final del agente | marcador |
| `agent_runs` | `result` | resultado de la corrida | marcador |
| `outbound_messages` | `body`, `resolution_note` | mensajes del operador y avisos | `[borrado]`; `null` |
| `outbound_documents` | `bytes`, `purged_at` | el PDF enviado | `null`; momento de la purga |
| `inbound_events` | `content`, `conversation_ref` | texto entrante rechazado o fallido, y la dirección | `null` |
| `customer_feedback` | `comment` | comentario de la valoración | `null` (el `value` queda) |
| `contact_decisions` | `text`, `template` | texto de un seguimiento | `[borrado]`; `null` |
| `contact_links` | `reason`, `revoke_reason` | motivo que escribió el equipo | `[borrado]` |
| `channel_conversation_bindings` | `recipient_ref`, `redacted_at` | la dirección del contacto (teléfono, id de Meta, sesión web) | su SHA-256 en hex; momento de la anonimización |
| `channel_conversation_bindings` | `notice_address`, `notice_address_at` | el correo que dejó el visitante web para el aviso de respuesta (ADR-081) | `null`; `null` |
| `reply_notices` | `address` | el mismo correo, en cada aviso enviado | `[borrado]` |
| `session_transcripts` | la fila completa | transcripción de una llamada | **se borra** (ya era borrable, ADR-069 D4) |
| `sales.workspaces` | `state` | hechos que dijo el cliente, despacho | marcador + `items` |
| `sales.workspace_transitions` | `operations`, `changes`, `result` | las mismas palabras, operación por operación | `[]`; `[]`; marcador |
| `sales.quote_requests` | `delivery` | destino del despacho | marcador |
| `sales.quote_v2_requests` | `request` | cliente de la cotización (nombre, RUT, correo, teléfono) | sin `customer`, + marcador (líneas y totales quedan) |
| `sales.quote_autonomous_decisions` | `snapshot`, `quote_request` | lo mismo | sin `customer`, + marcador (`promotion` y `measurements` quedan) |

- **Lo que se conserva para las métricas:** filas, ids, tiempos, estados, motivos en código, capacidades usadas, tokens, costos, valoraciones (`value`), montos (`measurements`, `presented_gross`), números de cotización y todos los hashes. La consola sigue contando conversaciones, el embudo, las lecturas repetidas, las derivaciones, los finales y los costos de esas conversaciones.
- **Lo que se pierde de las métricas:** en las conversaciones anonimizadas, los conteos que leían el contenido de un resultado (por ejemplo, el `previewId` de una vista previa de cotización) y el `reason` de una derivación de la plataforma. Las vistas de la consola miran ventanas cortas, así que no lo notan.
- **El hilo:** `thread()` sigue mostrando cada turno con su hora y su estado de entrega. El texto del cliente y del agente sale vacío, y el del operador dice `[borrado]`.
- **La dirección del cliente.** `recipient_ref` pasa a su SHA-256. El despacho de salida cancela (`conversation_closed`) cualquier mensaje a un binding anonimizado, así que nunca se envía a un hash.

### D3 — Una excepción acotada en los triggers

- **Migración Core `0039_conversation_retention`:**
  - agrega `channel_conversation_bindings.redacted_at`;
  - agrega `r4_retention_redacts(old, new, columnas)`. Solo es verdadera si:
    - la transacción hizo `set local r4.redaction = 'retention'`;
    - nada fuera de esas columnas cambió;
    - cada columna queda en `null`, `[borrado]`, `[]` o en el JSON anterior con claves quitadas más el marcador;
  - agrega `r4_retention_redact(json, claves)`, que arma ese JSON;
  - reemplaza las funciones de los triggers protegidos con esa única excepción por tabla. Son las de `memory_entries`, `context_snapshots`, `action_*`, `observations`, `temporal_events`, `goal_transitions`, `contact_decisions`, `customer_feedback`, `goals`, `human_requests`, `contact_links` y los bindings.
- **Migración Sales `0013_sales_conversation_retention`:** hace lo mismo con `sales.forbid_mutation()` para las tablas Sales de D2. Core no nombra ninguna tabla Sales.
- **Siempre rechazado:**
  - el `DELETE`;
  - cualquier cambio a ids, tiempos, estados o hashes;
  - escribir texto nuevo, o una clave que no estaba, en una columna de contenido;
  - cualquier cambio sin la marca de la transacción.
- **El binding:** `redacted_at` pasa de `null` a un valor una sola vez, solo con la marca y solo en un binding cerrado. `recipient_ref` solo puede pasar a su propio SHA-256, en ese mismo cambio.
- **La marca no es una credencial:** cualquier rol de la aplicación puede ponerla. Lo que la acota es lo que permite: solo quitar contenido, nunca escribir otro.

### D4 — Cómo corre

- **Dónde:** en cada gateway de canal (`apps/channel-gateway`), junto a la purga de transcripciones de ADR-069 D4. Corre al arrancar y después cada 24 horas.
  - Cualquier gateway puede llevarlo, porque recorre los canales de `R4_RETENTION_CHANNELS` y no solo el suyo.
  - Es idempotente y seguro aunque corra en varios procesos a la vez. Cada lote bloquea sus bindings, vuelve a verificar D1 y salta lo que ya tiene `redacted_at`.
  - Se eligió el gateway y no `apps/scheduler` porque todos los despliegues de canal ya lo tienen, igual que la purga de transcripciones.
- **Lotes:** 100 conversaciones por transacción y hasta 20 lotes por pasada. El primer día con datos vencidos será el más grande.
- **Variables:**
  - `R4_RETENTION_MODE`:
    - `off`, por defecto;
    - `dry_run`: ejecuta lo mismo y hace `rollback`. Las cuentas por tabla son exactas y no cambia nada;
    - `on`.
  - `R4_RETENTION_CHANNELS`: lista separada por comas, por ejemplo `web,whatsapp`. Sin definir, todos los canales.
- **Orden de encendido:**
  1. primero `dry_run`, y el owner mira las cuentas;
  2. después `on`, canal por canal si conviene.
- **Auditoría:** una línea de log por lote (`retention.batch`) con el modo, la cantidad de conversaciones y las filas por tabla. Nunca lleva texto. Queda además `redacted_at` en cada binding. No hay tabla nueva.
- **Correos que quedaron (2026-12-11):** las anonimizaciones anteriores a esta corrección dejaban el correo del aviso (`notice_address` y `reply_notices.address`). El primer lote de cada pasada lo borra también en los bindings ya anonimizados de los canales de la pasada, aunque no venza ninguna conversación. Lo cuenta aparte (`channel_conversation_bindings_backfill`, `reply_notices_backfill`), también en `dry_run`. Es idempotente y no necesita migración.
- **Paquetes de agente:** el paquete Sales entrega sus tablas al job (`GatewayBindings.retention`). Corren en la misma transacción que las de Core.

### D5 — Pedidos del titular, desde el día 1

- **El pedido:** el cliente escribe a la dirección que indica la política de privacidad.
- **Encontrar la conversación:** el chat web es anónimo, así que un operador la busca con lo que el cliente aporte: número de cotización, correo que dio o fecha. Con eso obtiene un `task_id`.
- **Los comandos**, en el servidor de producción:
  - **acceso:** `npm run production:sales:control -- retention export --task <id>` imprime en JSON el hilo de todas las tareas de esa conversación. Solo lee;
  - **vista previa:** `retention preview --task <id>` cuenta por tabla lo que se anonimizaría, sin cambiar nada;
  - **supresión:** `retention redact --task <id>` anonimiza ahora la conversación completa, con las mismas reglas de D2 y D3.
- **Si el caso sigue abierto,** `redact` se rechaza (`conversation_not_closed`). El operador primero cierra el caso (`tasks cancel`) o espera a que se cierre.
- **En la consola:** un botón queda para después y pasa primero por el lienzo.

### D6 — Operación (fuera de este repositorio)

Estas reglas son parte de la decisión, pero no se implementan en el código de R4:

- **Respaldos de la base en el servidor:** se conservan 4 semanas, con poda automática. Así lo anonimizado desaparece de los respaldos en ese plazo.
- **Copias fuera del servidor** (por ejemplo S3, todavía no habilitado): su ciclo de vida no puede durar más que la retención, porque un respaldo no se puede anonimizar.
- **Análisis:** se hace sobre los datos vivos, ya anonimizados, o sobre exportaciones anonimizadas. Nunca sobre un respaldo.
- **Logs de los procesos:** rotan a los 30 días y no deben contener texto de mensajes de clientes ni del agente.
- **Copias fuera de R4** (decisión 3): cada sistema implementa la misma regla en su propio repositorio:
  - el desk (ADR-062): sus contactos, los resúmenes de oportunidades y sus eventos. Esto cierra también la retención de oportunidades perdidas que ADR-062 dejó abierta;
  - el servicio de Cotizaciones: el cliente y el PDF de cada cotización;
  - el buzón que envía las cotizaciones.
- **Entrenamiento (decisión 9):** solo con datos ya anonimizados. Hoy no existe ninguna exportación.

### D7 — Lo que este trabajo no toca

- Lo que retenga el proveedor del modelo, que depende del contrato (decisión del owner, en el documento de privacidad).
- Las tablas de la tienda: ADR-059 las dejó sin datos personales.
- `sales.checkout_purchase_requests.consent_token`: un token opaco del artefacto de consentimiento, no texto libre. Hoy solo existe en sandbox.

## Evaluación

- **Unitarios** (`tests/unit/conversation-retention.test.ts`):
  - la configuración: `off` por defecto, y la lista de canales;
  - los comandos del titular;
  - que la lista de D2 nunca nombre un id, un tiempo (salvo las marcas de purga y la hora del correo del aviso, que se borra con él), un estado, un hash, tokens, una versión ni un valor.
- **Integración contra PostgreSQL** (`tests/integration/conversation-retention.test.ts`). Usa conversaciones sintéticas con un texto único en cada columna de contenido, y prueba que:
  - después de anonimizar, ese texto y la dirección del contacto no aparecen en ninguna fila de ninguna tabla (`public` y `sales`);
  - fuera de las columnas de D2, todas las tablas quedan idénticas byte a byte;
  - `dry_run` no cambia nada;
  - el filtro de canal funciona, y sin filtro se cubren todos;
  - lo reciente, lo abierto y lo derivado no vence;
  - el pedido del titular se rechaza con el caso abierto, y después anonimiza y deja de exportar el texto;
  - nunca se envía a un binding anonimizado;
  - una pasada posterior borra el correo del aviso que quedó en un binding ya anonimizado, aunque no venza nada; `dry_run` solo lo cuenta, y un binding anonimizado nunca entrega ese correo a la búsqueda del cliente (`keyOfTask`);
  - los triggers siguen rechazando cualquier otro cambio, con y sin la marca.

## Pendiente y NOT_RUN

- **NOT_RUN:**
  - el `dry_run` en producción y sus cuentas por canal;
  - la poda de respaldos y la rotación de logs en el servidor (D6);
  - revisar que los logs actuales no guarden texto de mensajes;
  - la misma regla en el desk, Cotizaciones y el buzón.
- **Despliegue:** la cabeza del esquema Core pasa a `0039_conversation_retention`. Gateways y workers se actualizan juntos, como en cada migración.
