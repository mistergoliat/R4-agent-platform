# ADR-053 — Omnicanalidad: un agente por canal, contactos, personas y clientes

- **Identificador:** `R4-OMNI-01`
- **Estado:** **Propuesto** (owner, 2026-11-19: «sí porfa»). Implementar cada fase necesita autorización explícita del
  owner.
- **Fecha:** 2026-11-19
- **Mandato:** owner, 2026-11-19. Pensar la omnicanalidad (WhatsApp, Facebook, Instagram, web): dónde se guarda la
  información, cómo se separa por canal y cómo se vinculan los canales. En la consola, Don Pesín va separado por canal,
  porque los clientes se comportan distinto en cada uno; los workers ya están separados así.
- **Autoridad superior:** Constitución («el estado durable sobrevive al reinicio»; «la salida del modelo no es
  confiable»; «no agregar infraestructura sin necesidad demostrada»); AGENTS.md (Customer fuera de Core); ADR-039
  (identidad de cliente: D1 bloqueado); ADR-045 (carril de conversación); ADR-046 (canal web); ADR-049 (consola).

## Contexto

Hechos verificados:
- **R4 conoce solo identidades de canal.** Cada conversación es un binding con `channel`, `accountRef` y
  `recipientRef`, abierto por la ingress a partir de la firma del proveedor (ADR-039, Contexto).
- **Cada canal ya es un agente aparte.** WhatsApp es `sales`, en el carril `sales-production@N` (ADR-045). La web es
  `sales-web`, en `sales-web@N` (ADR-046). Cada uno tiene su gateway, su worker, su perfil de capacidades y sus
  versiones. El paquete de Ventas es el mismo.
- **El chat web de QA guarda sus conversaciones en otra base.** La decisión 3 del ADR-046 lo aísla de producción, así
  que la consola, que lee la base de producción, no las ve. El edge del chat guarda solo una copia para mostrar.
- **La identidad de cliente está bloqueada.** Saber qué cliente comercial corresponde a un contacto depende de CIA, y
  esa decisión (D1 del ADR-039) sigue pendiente. El traspaso entre canales con link firmado quedó estacionado el
  2026-11-12 por esa razón.

## Decisión 1 — Un solo depósito: la base de producción de R4

Todas las conversaciones de todos los canales se guardan en la base de producción de R4, con las mismas tablas: tareas,
runs, pasos, entradas, salidas y pedidos humanos. El canal y la cuenta van en cada binding. El edge de un canal nunca es
el registro: solo muestra.

Una cuenta de QA conectada a producción, como el chat de la tienda de QA, usa su propio `accountRef`. Así se puede
filtrar en las métricas y apagar sin tocar las demás cuentas. Esto reemplaza la decisión 3 del ADR-046 («base propia en
QA») **cuando el owner autorice conectar el chat web**. Mientras tanto, esa decisión sigue vigente.

## Decisión 2 — Un agente por canal

Cada canal tiene su propia identidad de agente, `sales-<canal>`:

| Canal | Agente | Estado |
|---|---|---|
| WhatsApp | `sales` (`sales-production@N`) | En producción |
| Web | `sales-web` (`sales-web@N`) | En QA, con base propia |
| Instagram | `sales-instagram` | No construido |
| Facebook (Messenger) | `sales-facebook` | No construido |

Cada uno tiene:
- su worker y su gateway (o una ruta propia en un gateway multicanal, ADR-046 punto 7);
- su perfil de capacidades: la web solo lee, WhatsApp cotiza;
- sus versiones, su despliegue gradual, sus topes y su presupuesto de modelo;
- sus métricas, su calidad y sus incidentes.

**Por qué:** el visitante web mira y compara, en WhatsApp se cotiza y se paga, y en Instagram llegan preguntas sueltas
desde una publicación. Un cambio pensado para un canal no debe mover a otro, y cada canal se mide contra sí mismo.

**En la consola:** cada agente aparece como «Don Pesín · WhatsApp», «Don Pesín · Web», etc. Un canal que R4 no ejecuta
aparece como planificado, nunca como activo. Ventas, calidad y lanzamientos se leen por agente.

## Decisión 3 — Tres capas: contacto, persona y cliente

| Capa | Qué es | Autoridad |
|---|---|---|
| **Contacto** | Quién escribe en un canal (número de WhatsApp, ID de Instagram o de Messenger, sesión web) | R4, con la firma del proveedor (vigente) |
| **Persona** | Varios contactos que una prueba une como el mismo ser humano | R4 (esta ADR) |
| **Cliente** | La cuenta comercial: pedidos, datos, historial de compra | Autoridad de identidad externa, CIA (ADR-039, D1 bloqueado) |

La persona **no** es el cliente. Unir dos contactos no abre pedidos ni datos de ninguna cuenta. Por eso la persona se
puede construir sin CIA.

Contacto y persona son primitivas genéricas de canal (`live-ops`), sin conceptos de Ventas. Cliente sigue fuera de Core.

## Decisión 4 — Cómo se vinculan los contactos

Un vínculo une dos contactos en una persona. Guarda el método, la evidencia, quién lo creó, cuándo y cuándo se revocó.
Nunca se borra: se revoca.

| Método | Prueba | Quién lo inicia |
|---|---|---|
| **Código puente** | En un canal, el cliente aprieta «Seguir por WhatsApp» (o por la web). El otro canal recibe un código de un solo uso, válido 10 minutos, en un mensaje ya escrito o en un link firmado. Cuando el código llega desde un contacto, queda probado que la misma persona controla los dos | El cliente |
| **Código de verificación (OTP)** | R4 envía un código por un canal y el cliente lo repite en el otro (diseño R4-J4-SEC-OTP) | El agente o el cliente |
| **Operador** | Una persona del equipo une dos contactos, con motivo. Queda marcado como «vinculado por operador» | El operador, desde la consola |

**Nunca vinculan:** la coincidencia de nombre, un teléfono o un correo escrito en un chat sin verificar, ni una inferencia
del modelo. Un dato declarado sirve solo como pista para ofrecer la verificación.

**Qué habilita cada vínculo:**
- **Cualquier vínculo:** la ficha de la persona en la consola, con sus conversaciones de todos los canales en una línea
  de tiempo.
- **Código puente u OTP:** además, continuidad para el agente. Por ejemplo, «ayer en la web viste esta barra», o «tu
  cotización de WhatsApp sigue vigente». Usarlo es un cambio de comportamiento: necesita una versión nueva de cada
  agente, con su evaluación.
- **Cliente verificado (CIA):** pedidos, despachos y datos de la cuenta. Sigue bloqueado por ADR-039.

**Revocar:** desde la consola, con motivo. El agente deja de usar la continuidad desde la siguiente vuelta.

## Fases

| Fase | Contenido | Estado |
|---|---|---|
| F0 | Consola separada por canal (Decisión 2) | Hecha en la consola, sin desplegar |
| F1 | Chat web sobre la base de producción, con cuenta de QA (Decisión 1) | Espera que QA vuelva a estar encendido y la autorización del owner |
| F2 | Vínculos (tabla, código puente web → WhatsApp, operador) y ficha de persona en la consola | **Autorizada (owner 2026-11-30).** Diseño técnico abajo; construir y desplegar cada paso sigue pidiendo OK |
| F3 | Continuidad para el agente (versiones nuevas de `sales` y `sales-web`) | Propuesta |
| F4 | Adaptadores de Instagram y Facebook (API de mensajería de Meta), con su agente y su worker | Propuesta |
| F5 | Persona → cliente con CIA | Bloqueada por ADR-039 D1 |

## Decisiones del owner

1. **Código puente visible** en el mensaje ya escrito de WhatsApp: «Hola, vengo del chat de la tienda. Código: 4F7K».
   Sirve una vez y vence en 10 minutos. (Owner, 2026-11-30.)
2. **El vendedor une él mismo** dos contactos, con un motivo obligatorio. Queda marcado «unido por vendedor» y se puede
   deshacer. No da acceso a pedidos ni a datos de una cuenta. (Owner, 2026-11-30.)
3. **12 meses desde el último mensaje, en todos los canales.** Después se anonimiza. Un pedido del titular se atiende
   antes (ADR-070). (Owner, 2026-11-30.)
4. Qué va primero, Instagram o Facebook: abierta.
5. El número de WhatsApp que el módulo de la tienda ofrece es **la línea de Pesín** (la de R4). Así los mensajes que
   llegan desde la web quedan en R4 y en la mesa. (Owner, 2026-11-30.)
6. **Código de 4 caracteres**, y **la consola también une y deshace** (no solo muestra la ficha). (Owner, 2026-11-30.)
7. **Entre todos los canales, no solo de la web a WhatsApp** («las conversaciones se conectan también desde los otros
   canales»). El código se emite para cualquier contacto y se canjea en cualquier otro canal; la unión por vendedor o
   consola ya es entre cualquier par. Primero se construye web → WhatsApp; cada emisor nuevo (Instagram, Facebook,
   WhatsApp → web) es un paso propio. Pantallas de F2 aprobadas en el lienzo (v100). (Owner, 2026-11-30.)

## F2 — diseño técnico

Leído en el código de `main` (e90d9e6). F2 une contactos para verlos juntos. **No** cambia lo que el agente sabe: la
continuidad para el agente es F3.

### Qué es un contacto hoy

- **Un contacto** es el par `(channel, conversation_key)` de `channel_conversation_bindings`.
  - `conversation_key` = HMAC con `IDENTITY_HASH_KEY` de canal, cuenta y `recipient_ref` (`rollout.ts`, `conversationKey`).
  - El vínculo guarda las dos claves tal como las calcula cada gateway. No hace falta que coincidan entre canales.
  - Lo que sí hace falta es que la clave de cada gateway no cambie. Si se rota `IDENTITY_HASH_KEY`, los vínculos
    anteriores dejan de encontrar sus conversaciones, igual que hoy las bajas de `contact_opt_outs`.
- **`recipient_ref`** es el teléfono en WhatsApp. En la web es la referencia opaca de la conversación (`r4Ref` del
  edge), que cambia con «Nueva conversación».
- **Las tablas de contacto** ya usan esa clave y no guardan datos personales: `contact_opt_outs`, `contact_decisions`
  (0029).

### Datos (una migración aditiva, la siguiente libre; hoy 0034, porque #178 reserva 0033)

| Tabla | Columnas | Reglas |
|---|---|---|
| `contact_bridge_codes` | `code_sha256` (pk), `channel`, `conversation_key` (quien lo pidió), `created_at`, `expires_at`, `redeemed_at`, `redeemed_channel`, `redeemed_key` | El código nunca se guarda en claro. Se canjea una vez, antes de `expires_at` (10 min), y solo desde **otro** canal. Se pueden borrar las filas vencidas hace más de un día: no son evidencia |
| `contact_links` | `link_id` (pk), `a_channel`, `a_key`, `b_channel`, `b_key` (par ordenado), `method` (`bridge_code` \| `operator`), `evidence` jsonb (`{inboundId}` o `{taskIds}`), `reason` (obligatorio con `operator`), `created_by`, `created_at`, `revoked_at`, `revoked_by`, `revoke_reason` | Solo agregar. La única actualización permitida es revocar una vez, por trigger como `contact_opt_outs`. Un solo vínculo activo por par |

- **No hay tabla de personas.** Una persona es el componente conexo de los vínculos activos. Se calcula al leer con un
  CTE recursivo, con un tope de 20 contactos.
- **Retención (ADR-070).** Los vínculos solo tienen claves hash y quedan aunque la conversación se anonimice. La ficha
  mostrará esa conversación sin texto.

### Código puente: web → WhatsApp

1. **El cliente aprieta «Seguir por WhatsApp»** en el chat (botón del edge, `r4chat:advisor`).
2. **El edge genera el código** solo si la conversación ya llegó a R4 (tiene mensajes).
   - Son 4 caracteres del alfabeto `23456789ABCDEFGHJKLMNPQRSTUVWXYZ`, sin 0, O, 1 ni I.
   - Hasta 3 códigos por conversación cada 10 minutos.
3. **El edge envía a R4 un evento firmado** por el webhook web de siempre:
   - `{type: "bridge", eventId, accountRef, conversationRef, codeSha256, occurredAt}`;
   - `WebInboundAdapter.parse` lo acepta como `presence` y `feedback`;
   - el ingreso lo guarda con `recordBridgeCode(channel, conversationKey, codeSha256)`, con vencimiento a 10 minutos
     según la hora de R4.
4. **El edge entrega el código al widget** solo después de que R4 lo aceptó. El widget lo manda en
   `r4chat:advisor {code}`.
5. **El módulo** (`openAdvisor`, versión nueva 0.6.10 / 0.6.11) agrega la línea `Código: XXXX` al texto que arma. Valida
   el formato y no agrega ningún dato personal.
6. **WhatsApp.** En `ChannelIngress`, donde hoy se detectan las palabras de baja (ADR-055, misma transacción):
   - si el texto de un canal distinto del que pidió el código trae un código según el patrón del pack, se calcula el
     hash y se canjea con `select … for update`;
   - si es válido, se crea el vínculo `bridge_code` con `{inboundId}` como evidencia;
   - si no, no pasa nada;
   - el patrón lo entrega el pack (`bindings.bridge`, `/c[oó]digo:?\s*([2-9A-HJ-NP-Z]{4})/i`), como las palabras de baja.
     Core no conoce el texto.
7. **El mensaje sigue igual hacia Pesín.** En F2 el agente no recibe nada nuevo: verá un saludo con un código. Quitar la
   línea o explicársela al agente es parte de F3.

### Vínculo por el vendedor

- **Escope nuevo `contact.link`** en `HUMAN_SCOPES`. Se agrega al techo del firmante de la mesa (`DESK_SIGNER_SCOPES`)
  y al de la consola.
- **Rutas de `r4-api`,** con el operador firmado de siempre (ADR-048, ADR-050):
  - `POST /v1/contacts/links {taskIdA, taskIdB, reason}`: resuelve el contacto de cada tarea desde su binding. Rechaza:
    la misma tarea o el mismo contacto, un motivo de menos de 3 caracteres, y un par ya vinculado (responde el
    existente).
  - `POST /v1/contacts/links/:id/revoke {reason}`.
  - `GET /v1/tasks/:id/person` → `{contacts: [{channel, taskIds, link: {linkId, method, createdBy, createdAt}}]}`.
  - `GET /v1/contacts/channels?days=N` (1–31, por defecto 30; lector de servicio u operador) → `{days, channels:
    [{channel, contacts}], linked: [{channels: [a, b], contacts: [nA, nB]}]}`. Cuenta los contactos con una conversación
    en la ventana, por canal, y por cada par de canales cuántos de ellos están unidos por un vínculo activo a un contacto
    del otro canal que también conversó. Se dan los dos lados porque una persona puede tener dos contactos en un mismo
    canal (dos navegadores, un teléfono). Solo números: ninguna clave, ninguna tarea. (Agregado 2026-12-11.)
    Además (dueño, 2026-12-11: «sí, crúzalos») `people: [{channels: [a, b], people, byLink, byProfile}]` y
    `profileMatch: off|ok|partial|unavailable`: las personas que conversaron en los dos canales, unidas por un vínculo
    activo **o** por el mismo cliente de Customer Profile (cada persona una vez; `byLink` si un vínculo ya une los dos
    lados, `byProfile` si solo el perfil). R4 resuelve en CP la clave propia de cada contacto (el número de WhatsApp, o
    el correo que dejó un visitante web para avisos), una llamada por clave distinta, pocas a la vez y con un tope de
    tiempo dentro de la lectura de la consola; las claves van solo a CP y las referencias no salen de R4. Sin CP, o si
    CP no responde, se cuenta solo por vínculos y `profileMatch` lo dice. No une: a quien no dejó correo en la web, ni
    un correo o teléfono que CP no conoce o que es de más de un cliente.
- **`created_by`** es el `humanRef` del operador, y el nombre visible sale del registro de operadores. Nunca viene del
  cuerpo del pedido.

### Lo que necesita la mesa (contrato; el código es del desk)

- **Leer la persona** de una conversación con `GET /v1/tasks/:id/person`, y los hilos con el
  `GET /v1/tasks/:id/thread` de siempre. Muestra una ficha con una línea de tiempo por canal, marcada «unido con código»
  o «unido por vendedor (motivo)».
- **Unir y deshacer** con las dos rutas de escritura. El motivo es obligatorio.
- **Las pantallas** pasan primero por el lienzo «Consola R4».

### Abuso y seguridad

- **Un código no abre nada:** solo junta conversaciones para el equipo. No da pedidos, datos de cuenta ni continuidad
  al agente.
- **Adivinar códigos no sirve:**
  - hay pocos activos a la vez, viven 10 minutos y se canjean una sola vez;
  - cada intento es un mensaje de WhatsApp que Pesín responde;
  - el peor caso es una ficha mal unida, que el vendedor deshace.
  - ponytail: sin tabla de intentos. Agregar un límite por contacto si los registros muestran intentos.
- **Nunca une:** el nombre, ni un teléfono o un correo escritos en el chat, ni lo que infiera el modelo (Decisión 4).
- **El código no lleva datos personales.** R4 guarda solo su hash.

### Orden de construcción

1. **R4:** migración, store, evento `bridge` del adaptador web, canje en el ingreso, rutas de `r4-api` y escope.
   - Pruebas unitarias: patrón y alfabeto; canje único, vencido y desde el mismo canal; par repetido; revocar.
   - Pruebas de integración: los dos gateways sobre una base.
   - Un despliegue normal más el árbol web.
2. **Edge:** `POST /api/bridge`, el evento firmado y el código en `r4chat:advisor`. Pruebas del servidor del chat.
3. **Mesa:** la ficha de persona más unir y deshacer, después de aprobar el lienzo. Con 1 y 3 el vendedor ya puede
   unir a mano, antes de tener el módulo nuevo.
4. **Módulo 0.6.10 / 0.6.11:** la línea del código. Se instala cuando vuelva QA. Después, una prueba real de punta a
   punta: web → WhatsApp → ficha en la mesa.

**NOT_RUN** hasta el paso 4: el flujo real con un WhatsApp y el módulo instalado.

### Decidido por el owner (2026-11-30)

- **Largo del código: 4 caracteres** (unas 920 mil combinaciones; suficiente con 10 minutos y uso único).
- **La consola también une y deshace**, además de mostrar la ficha, con el mismo motivo obligatorio que la mesa. Su
  pantalla pasa primero por el lienzo.

## Fuera de alcance

- Identidad de cliente, autorización individual y datos de Customer Profile (ADR-039).
- Inicio de sesión automático desde un link (decisión del owner del 2026-11-12: el link lleva al login o al carrito).
- Unir conversaciones en una sola: cada canal sigue con su conversación, con sus reglas de ventana.

## Consecuencias

- Cada canal nuevo cuesta un adaptador, una identidad de agente, un worker y su evaluación. A cambio, ningún canal
  cambia el comportamiento de otro.
- La consola muestra una bandeja con filtro por canal. La ficha de persona llega en F2, también en la mesa de ventas.
- Las métricas de QA y de producción conviven en la base desde F1. Se separan por `accountRef`.
