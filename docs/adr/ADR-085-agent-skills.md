# ADR-085 — Skills: el agente carga las reglas de cada tarea solo cuando la conversación las necesita

- **Identificador:** `R4-SKILLS-01`
- **Estado:** **Propuesto.** Solo diseño. Implementarlo necesita autorización explícita del owner, y activar una versión
  necesita además su autorización por SHA exacto.
- **Fecha:** 2026-12-17
- **Mandato:** owner, 2026-12-17. Primero planteó: «creo que debemos agregar una sección de skills que ya debería estar
  diseñada». Después pidió: «dale, escribe el ADR de skills».
- **Autoridad superior:**
  - Constitución. Un agente tiene goal, contexto limitado, skills y capabilities. La pregunta abierta 21 es «¿Qué es un
    skill, cómo se versiona y cómo se relaciona con capabilities?». Además: «la salida del modelo no es confiable» y
    «la evaluación va con la implementación».
  - PRD §6: `AgentDefinition.skills`.
  - ADR-005: el pack de Sales trae sus propias skills.
  - ADR-076: cómo entra a la llamada el texto de la plataforma y cómo se conserva el caché.
  - ADR-079: el tiempo de una respuesta depende sobre todo del número de llamadas al modelo.
- **Adelanta:** una parte de R4-L («skills registry»). Las skills quedan **dentro de la definición del agente**. Un
  registro compartido en ejecución sigue en R4-L.
- **Responde:** la pregunta 21 de la Constitución, para este alcance.

## Contexto

**El campo existe y nadie lo usa.**
- `AgentDefinition.skills` existe desde el primer commit de la plataforma (2026-09-22). Es una lista de slugs y vale `[]`
  por defecto.
- Ninguna definición lo llena y ningún componente lo lee.
- La Constitución dejó abierta la pregunta 21 y el PRD dejó el registro de skills para la última fase (R4-L).

**Cada mejora del agente se volvió más texto en `instructions`.**
- La definición del chat web (`sales-web@45`, en revisión) tiene 106 líneas y 49.882 caracteres (unos 12.500 tokens).
- El modelo lee todo ese texto en cada llamada, también cuando el cliente solo pregunta un horario.
- El tope del contrato es de 50.000 caracteres. Se puso en el esqueleto de la plataforma y no viene de ninguna
  medición.

**Efectos medidos:**
- **Reglas repetidas.** La `@45` quitó 7 reglas que estaban escritas dos o tres veces.
- **Cambios que se pisan.** Una regla nueva cambia la conducta en otra parte del texto, porque todas comparten el
  mismo espacio.
- **Tope alcanzado.** Desde la `@44`, cada regla nueva obliga a quitar otra.

**Línea base.** Las `@44` y `@45` en el examen fijo de 57 casos, con el modelo real:

| Medida | Valor |
|---|---|
| Tokens de entrada por llamada (p50) | 27.100 |
| Parte de la entrada servida desde caché | 0,88–0,89 |
| Llamadas al modelo por turno | 1,88–1,89 |

**Subir el tope no lo resuelve,** solo deja crecer el bloque. El problema es que todo está en un solo bloque, no el
tamaño del tope.

## Decisión 1 — Qué es una skill

- Es un bloque de instrucciones con nombre para una tarea: cotizar, despachar, armar un gimnasio, atender una
  postventa. La definición del agente la trae y la plataforma la pone en la llamada solo cuando la conversación la
  necesita.
- Tiene cuatro partes:

| Parte | Qué es |
|---|---|
| `id` | Un slug, único en la definición. |
| `when` | Una línea, de hasta 200 caracteres, que dice cuándo hace falta. |
| `instructions` | El texto de la skill, de hasta 8.000 caracteres. |
| `gates` (opcional) | Capabilities de la definición que exigen la skill cargada (ver Decisión 3). |

- **Es instrucción, no dato.** Entra con autoridad `AUTHORITATIVE`, igual que la definición, porque es parte de ella.
  Nunca viene del modelo, de un cliente ni de una capability.
- **No es una capability.** No ejecuta nada ni da permisos. Las capabilities siguen gobernadas por `capabilityScopes`,
  las policies y la ejecución gobernada.

## Decisión 2 — Dónde vive y cómo se versiona

- **Dentro de la `AgentDefinition`.** El campo `skills` deja de ser una lista de slugs y pasa a ser una lista de
  objetos (Decisión 1). La definición sigue siendo inmutable: cambiar una skill es una versión nueva del agente, como
  hoy.
- **Sin tabla ni registro nuevo.** El snapshot de contexto ya dice qué definición y qué versión vio cada llamada.
  Además de eso, dirá qué skills estaban cargadas.
- **Skills compartidas entre canales.** Para usar la misma skill en web, WhatsApp, Instagram y Facebook, el pack de
  Sales arma cada definición desde un archivo fuente por skill. En ejecución, cada definición lleva su propia copia.
  Compartirlas en ejecución sigue en R4-L.
- **Cambio de contrato.** Hoy todas las definiciones registradas tienen `skills: []`. Antes de cambiar el esquema se
  comprueba esto con una consulta. Si alguna tiene slugs, el cambio no sigue adelante (falla cerrado).
- **Compatibilidad hacia atrás.** Una definición sin skills se comporta como hoy: no ve el índice, el campo
  `loadSkills` ni la decisión `load_skill`. Funciona igual que las banderas del protocolo de decisión de ADR-079.

## Decisión 3 — Cómo se carga

- **Índice.** Cada llamada lista las skills de la definición, cada una con su `id` y su `when`, y marca las que ya
  están cargadas. Lo genera la plataforma: no se escribe a mano en `instructions`.
- **El modelo la pide.** Hay dos formas:
  - El campo opcional `loadSkills` en `read_capability`, con hasta 3 ids. Es la forma normal: la skill se pide en el
    mismo paso en que el agente lee el catálogo y no suma llamadas. Entra desde el paso siguiente: la respuesta de ese
    turno ya la tiene, pero la lectura que la pidió se decidió sin ella.
  - La decisión nueva `load_skill`, para cuando no hay nada que leer. Suma una llamada, y solo la primera vez que esa
    skill hace falta en la conversación.
- **Pegajosa.** Una skill cargada queda en la tarea (la conversación) hasta que termina. No existe la descarga: hasta
  que una medición muestre lo contrario, no hace falta.
- **Disparadores de la plataforma.** La definición puede declarar que un hecho de la plataforma carga una skill antes
  de la llamada. Ejemplo: la entrada `[r4:valoracion-mal]` carga `mala-valoracion`. Solo valen hechos de la
  plataforma, nunca texto libre del cliente.
- **Compuerta.** Si el modelo pide una capability listada en `gates` de una skill que no estaba cargada en un paso
  anterior, la plataforma la rechaza con `skill_not_loaded`, igual que `capability_not_permitted`. Pedirla en el mismo
  paso no basta, porque esa decisión se tomó sin las reglas. El rechazo trae el `id` de la skill, el modelo la carga y
  vuelve a intentar. Así ninguna cotización se emite sin que el modelo haya leído antes las reglas de cotizar.
- **Id inválido.** Un id desconocido o que no está en la definición se rechaza, con el índice en la observación.

## Decisión 4 — Cómo llega al modelo y qué pasa con el caché

- **Orden en la llamada:**
  1. la definición base, el conocimiento firmado y las capabilities (igual para todas las conversaciones: es el
     prefijo cacheado de ADR-076);
  2. las skills cargadas, en el orden en que se cargaron;
  3. lo que cambia en cada llamada (conversación, memoria de trabajo, `asOf`, iteración).
- **Dentro del mensaje de sistema.** Las skills cargadas viajan en el mensaje de sistema, después de las capabilities.
  El modelo en uso solo cachea el prefijo del mensaje de sistema (medido el 2026-11-27; es la razón del orden `cache`
  de ADR-076). Una skill fuera de ese mensaje nunca se cachearía.
- **Caché.** El prefijo común sigue en caché entre conversaciones. Dentro de una conversación, la parte de las skills
  queda en caché desde la segunda llamada con el mismo conjunto. Cargar una skill invalida el caché solo desde ese
  punto.
- **Procedencia.** Cada ítem de skill lleva la definición, la versión y el `id` de la skill.

## Decisión 5 — Topes

| Qué | Tope |
|---|---|
| `instructions`, la base, en el contrato | Sigue en 50.000 caracteres. |
| `instructions`, la base, en el pack de Sales | 20.000 caracteres, vigilado por una prueba. |
| Cada skill | 8.000 caracteres. |
| Skills por definición | Hasta 16, con ids únicos. |

Una regla nueva se agrega a su skill y deja de competir con todas las demás.

## Decisión 6 — Primera versión: el mismo texto, repartido

- La primera versión con skills es la `@45` del chat web **sin cambiar una palabra**, solo repartida. Su número es la
  siguiente versión libre cuando se implemente. Así el examen mide el efecto del reparto y nada más.
- Reparto propuesto, con caracteres de la `@45` (líneas de `instructions` contadas desde 1):

| Skill | Cuándo se carga | Líneas de la `@45` | Caracteres |
|---|---|---|---|
| base | siempre: identidad, tono, alcance, salud, tarjetas, contacto, verdad y evidencia, conocimiento firmado, lectura del catálogo, disponibilidad y sin stock, despacho, consultas al equipo, ofertas, registro interno | el resto | 27.031 |
| `cotizacion` | el cliente pide una cotización formal, en PDF o por correo, o pide reenviar una | 68, 69, 71–74 | 7.430 |
| `gimnasio` | armar o equipar un gimnasio en casa | 40–48, 64 | 6.861 |
| `postventa` | un pedido, un reclamo, una garantía, un cambio, un armado o una mantención | 80–90 | 4.326 |
| `precios-especiales` | un descuento por cantidad, un revendedor, un proyecto o un pedido grande | 16–22 | 2.708 |
| `mala-valoracion` | la entrada `[r4:valoracion-mal]` (disparador de la plataforma) | 92–97 | 1.527 |

- **Despacho y disponibilidad quedan en la base.** Son cortos (1.670 y 2.269 caracteres) y suelen hacer falta en el
  primer paso de un turno («¿cuánto sale el despacho a…?», «¿tienen…?»). Como skills, costarían una llamada extra justo
  ahí.
- **Compuertas:**
  - `quote.preview`, `quote.create` y `quote.email` exigen `cotizacion`;
  - `catalog.build_step` exige `gimnasio`.

  En los dos casos hay pasos antes (leer productos, preguntar por el despacho o el presupuesto) donde la skill se carga
  sin llamada extra.
- **La base queda en 27.031 caracteres,** sobre el tope de 20.000 de la Decisión 5. Bajarla es un segundo paso, en
  otra versión con su propio examen:
  - pasar a cada skill los momentos del registro interno que le pertenecen (cotización, postventa);
  - quitar lo que siga repetido.

## Efecto en el costo y el tiempo

**Supuestos de la estimación:**
- los precios del modelo en uso: la entrada en caché cuesta 12 veces menos que la entrada nueva;
- unos 4 caracteres por token;
- la línea base del Contexto: 27.100 tokens por llamada, con 0,88 desde caché.

| | Hoy | Con skills |
|---|---|---|
| Instrucciones en cada llamada | unos 12.500 tokens | base de unos 6.800 tokens, más las skills cargadas |
| Tamaño de cada skill | | `cotizacion` ~1.900, `gimnasio` ~1.700, `postventa` ~1.100, `precios-especiales` ~700, `mala-valoracion` ~400 tokens |
| Costo de entrada por llamada, sin skills cargadas | 100 % | unos 9 % menos |
| Costo de cargar una skill | | una vez a precio de entrada nueva; después, a precio de caché |
| Costo de entrada de una conversación de unas 10 llamadas, con una skill cargada | 100 % | unos 3 % a 5 % menos |

- **El costo casi no cambia.** Las instrucciones ya viajan casi todas desde caché, así que achicarlas ahorra poco
  dinero. El ahorro no justifica este cambio por sí solo.
- **El tiempo casi no cambia.** Depende sobre todo del número de llamadas (ADR-079). Una skill de compuerta que no se
  cargó antes suma una llamada, una vez por conversación. El examen lo vigila.
- **Lo que sí cambia:**
  - en cada llamada el modelo lee alrededor de la mitad de las reglas: la base y las de la tarea en curso;
  - cada skill tiene su propio espacio para crecer;
  - un arreglo toca una sola skill y se mide con los casos de su área.

## Evaluación

**Examen fijo.** Son los 57 casos, más las repeticiones de los casos inestables, con el modelo real, igual que para la
`@44` y la `@45`. La versión con skills tiene que cumplir todo esto:
- no pierde ningún caso que la `@45` aprueba, y su total es igual o mayor;
- llamadas por turno: como máximo las de la `@45` más 0,10;
- tiempo por turno (p50): como máximo el de la `@45` más 1 s;
- tokens de entrada (p50): menos que la `@45`;
- parte de la entrada servida desde caché: 0,85 o más;
- un control nuevo por caso: la skill esperada estaba cargada antes de usar su capability (por ejemplo, `cotizacion`
  antes de `quote.preview`);
- `skill_not_loaded` se cuenta como métrica. Es aceptable si el agente se recupera en el mismo turno.

**Pruebas de contrato:**
- el esquema: topes, ids únicos, y `gates` solo sobre capabilities de la misma definición;
- la compuerta;
- el disparador;
- el orden del contexto;
- la procedencia;
- una definición sin skills se comporta exactamente como hoy.

**Prueba del pack de Sales:** la base más las skills reproducen el texto de la `@45` línea por línea.

## Alcance

- **Dentro:**
  - el contrato de la definición;
  - el campo `loadSkills` y la decisión `load_skill`;
  - la fuente de contexto de skills;
  - la compuerta y los disparadores;
  - la versión web del pack de Sales.
- **Fuera:**
  - un registro compartido en ejecución;
  - descargar skills;
  - skills que cambian capabilities o permisos;
  - otros canales: van después de la web, cada uno con su versión y su examen;
  - cambiar de modelo.

## Rollback

Se vuelve a la versión anterior del agente y se migran las conversaciones abiertas, como en cualquier cambio de
versión. El contrato sigue aceptando `skills: []`, así que las definiciones anteriores no cambian.

## Riesgos

| Riesgo | Mitigación |
|---|---|
| El agente no carga una skill que necesitaba y responde solo con la base. | Un `when` claro en el índice, la compuerta en las capabilities que escriben y el examen por área. |
| Una llamada extra cuando la primera necesidad de una skill aparece en un turno sin lectura. | Lo vigila el límite de llamadas por turno del examen. |
| Cargar una skill invalida el caché desde ese punto, en esa conversación. | Lo vigila el límite de caché del examen. |

## Preguntas abiertas

- ¿Alguna parte de la base debería ser una skill propia? El candidato es la consulta al equipo
  (`request_consultation`, 2.901 caracteres). Se decide en el segundo paso, con mediciones.
