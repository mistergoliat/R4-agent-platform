# ADR-080 — La consola también muestra QA: la misma r4-api lee la base de QA, solo para leer conversaciones

- **Identificador:** `R4-CONSOLE-QA-READ-01`
- **Estado:** **Aceptado** (fusionado el 2026-12-05: «dale, fusiona el #226 y parte con Q1»). **Q1 autorizada**; Q2 y
  Q3 no.
- **Fecha:** 2026-12-05.
- **Mandato:** owner, 2026-12-04, sobre la consola: «debería tener acceso a pesín web-qa», sin una consola nueva que
  «gaste más memoria valiosa». El 2026-12-05 eligió la opción de una sola r4-api que lee también QA («dale con la
  primera, pásala por el canvas») y aprobó el lienzo («aprobado el canvas, dale con el ADR»).
- **Diseño visual aprobado:** lienzo «Consola R4», fila «Consola: ver QA sin otra consola»: tableros
  `QA-Conversaciones` (selector Producción / QA, franja «Estás viendo QA», lista) y `QA-Conversacion` (conversación y
  traza por llamada con «Modelo» y «En caché»).
- **Autoridad superior:** Constitución (las escrituras requieren ejecución gobernada; el estado durable es la fuente de
  verdad), ADR-049 (consola), ADR-050 (identidad de operadores), ADR-071 (roles de base por proceso).
- **Modifica:** la superficie de r4-api (rutas nuevas de solo lectura bajo `/v1/qa/`) y la consola (repositorio
  aparte). No cambia el Core, el kernel, los agentes ni ninguna base de datos.

## Contexto

QA tiene su propia base y sus propios procesos (gateway, worker y scheduler de QA) y corre el mismo código que
producción. Hoy la consola lee solo producción, así que una conversación de prueba en el chat de QA solo se puede
revisar con consultas a mano sobre la base. Para revisar una versión nueva de Pesín antes de llevarla a clientes, el
owner necesita ver esas conversaciones donde ve las de producción.

Opciones evaluadas:

| Opción | Memoria | Código | Riesgo |
|---|---|---|---|
| Una segunda r4-api apuntada a QA | un proceso Node más (~60–80 MB) | ninguno en R4 | la consola igual necesita elegir a cuál leer |
| **La r4-api actual con un segundo pool, solo lectura (elegida)** | ~10 MB (un pool chico) | rutas `/v1/qa/` | mezclar entornos por error: se evita con las decisiones de abajo |

El host tiene poca memoria libre; un proceso más compite con los workers del chat.

## Decisiones

### D1. Un segundo pool, opcional y de solo lectura

- r4-api acepta una variable opcional, `R4_QA_DATABASE_URL`. Sin ella, nada de este ADR existe: las rutas `/v1/qa/`
  no se registran y responden 404.
- Con ella, r4-api abre un segundo pool, chico (máximo 2 conexiones), con `applicationName` propio.
- El rol de base de ese pool **solo tiene SELECT** sobre las tablas que leen las rutas de D2 (en la línea de ADR-071).
  La garantía de no escribir en QA está en la base, no solo en el código.
- Nada del Core se construye sobre ese pool: ni el kernel, ni el runtime, ni migraciones, ni controles. r4-api no
  migra QA; QA se migra con su propio despliegue.

### D2. Superficie: solo las lecturas de una conversación

Bajo `/v1/qa/` se registran **solo** estas rutas, todas `GET`, como espejo exacto de su par de producción y con la
misma validación:

| Ruta QA | Par en producción | Para qué |
|---|---|---|
| `GET /v1/qa/conversations` | `GET /v1/production/conversations` | la lista (tablero `QA-Conversaciones`) |
| `GET /v1/qa/tasks/:id` | `GET /v1/tasks/:id` | cabecera de la conversación |
| `GET /v1/qa/tasks/:id/thread` | `GET /v1/tasks/:id/thread` | los mensajes |
| `GET /v1/qa/tasks/:id/outbound` | `GET /v1/tasks/:id/outbound` | estado de los envíos |
| `GET /v1/qa/runs/:id` | `GET /v1/runs/:id` | la ejecución |
| `GET /v1/qa/runs/:id/steps` | `GET /v1/runs/:id/steps` | la traza, con `modelCall` por paso |

- No hay en QA atención, métricas, incidentes, controles, aprendizaje, artefactos, gasto ni ninguna escritura.
- Las implementaciones son las mismas clases de lectura que usa producción, instanciadas sobre el pool de QA. No se
  duplica SQL.
- Cada respuesta de `/v1/qa/` lleva `environment: "qa"` en el cuerpo y la cabecera `R4-Environment: qa`. La consola no
  puede presentar como producción algo que vino de QA.

### D3. Mismo acceso que la lectura de producción

- Las seis rutas QA exigen el lector del plano de operador (ADR-049/ADR-050): un operador autenticado o la credencial
  de lectura de la consola, igual que `/v1/production/conversations`. En producción, `GET /v1/tasks/:id` y
  `GET /v1/runs/:id` no lo piden; sus espejos en QA sí.
- No hay un permiso nuevo: quien puede leer conversaciones de producción puede leer las de QA.

### D4. Los entornos nunca se mezclan

- Ninguna ruta de producción lee el pool de QA, y ninguna ruta QA lee el de producción. No hay consultas entre bases.
- `GET /ready` sigue dependiendo solo de producción. El estado de QA se informa aparte, en `checks.qa`
  (`absent` | `ok` | `unreachable`), y una QA caída nunca deja a r4-api como no lista.
- Las conversaciones de QA no entran en Hoy, Calidad, Informes, el gasto ni ningún total.

### D5. La traza muestra latencia y caché por llamada

Desde la migración 0036, cada paso guarda `modelCall { latencyMs, cachedInputTokens }`. Q1 agrega a la traza de
`runs/:id/steps` (producción y QA) los campos `modelLatencyMs` y `cachedInputTokens`. La consola los muestra como las
columnas «Modelo» y «En caché». Los pasos de la plataforma y los anteriores a 0036 traen `null` y se muestran «—».

El rol de solo lectura de D1 está en `ops/db/qa-readonly-grants.sql`.

### D6. La consola (repositorio aparte)

- Selector Producción / QA en el menú; el entorno viaja en la URL (`?env=qa`), sin estado oculto en el navegador.
- En QA: franja ámbar fija «Estás viendo QA», menú reducido a las conversaciones de Don Pesín web, solo lectura (sin
  responder, aprobar ni cancelar).
- La lista de rutas permitidas de la consola gana solo las seis rutas de D2.

## Fases

Q1 autorizada el 2026-12-05; Q2 y Q3 no. Cada despliegue necesita el OK explícito del owner.

1. **Q1 — r4-api:** D1–D5 en este repositorio, con sus pruebas. Desplegar sin `R4_QA_DATABASE_URL` no cambia nada.
2. **Q2 — host:** rol de solo lectura en la base de QA (D1) y la variable en el entorno de r4-api; reiniciar r4-api.
3. **Q3 — consola:** D5 y D6 en el repositorio de la consola, y su release.

## Evaluación (va con la implementación)

- Sin `R4_QA_DATABASE_URL`, todas las rutas `/v1/qa/` responden 404 y `checks.qa` es `absent`.
- Con dos bases de prueba, cada ruta QA devuelve datos de la base QA y nunca de la de producción, y al revés.
- Prueba de contrato: bajo `/v1/qa/` solo hay rutas `GET` y son exactamente las seis de D2.
- Con el rol de D1, un `INSERT`/`UPDATE` sobre el pool de QA falla con permiso denegado.
- QA inalcanzable: `/ready` sigue en 200, `checks.qa` es `unreachable` y las rutas QA responden 503.
- Sin principal o sin ámbito de lectura, las rutas QA responden igual que su par en producción (401/403).
- Cada respuesta QA trae `environment: "qa"` y la cabecera `R4-Environment: qa`.

## Consecuencias

- **A favor:** sin proceso nuevo (~10 MB); el owner revisa versiones nuevas en QA desde la consola; la traza muestra
  dónde se va el tiempo de cada respuesta, en ambos entornos.
- **En contra:** r4-api conoce dos bases. Se acota a un pool opcional de solo lectura y seis rutas, sin nada del Core
  encima.
- **Fuera de alcance:** escribir en QA desde la consola, métricas o gasto de QA, otros agentes o canales de QA, y
  comparar versiones lado a lado.
