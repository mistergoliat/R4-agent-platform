# ADR-085 — Skills: las instrucciones de un agente en piezas con nombre, que se corrigen sin una versión nueva

- **Identificador:** `R4-SKILLS-01`
- **Estado:** **Aceptado, revisión 2** (owner, 2026-12-22: «dale, corrige el ADR-085 y pero dale con todos»). Autoriza
  implementar los cuatro pasos de la Decisión 6 en PRs, sin tocar producción. Activarlo en producción necesita además su
  autorización por SHA exacto.
- **Fecha:** 2026-12-17; revisión 2, 2026-12-22.
- **Mandato (owner):**
  - 2026-12-17: «creo que debemos agregar una sección de skills que ya debería estar diseñada» y «en el futuro, si
    encontramos falencias en algo, no sea necesariamente una versión nueva como lo estábamos haciendo antes. Podrían a
    veces ser mejoras de skills como hotfixes». Sobre la consola: «quizás, se puedan editar desde ahí mismo».
  - 2026-12-21: «revisemos el tema de las skills antes de seguir soltando nuevas versiones de pesín», y separar las
    piezas del agente (modelo, prompt, skills, conocimiento, herramientas, iniciativa) para poder comparar una a una.
- **Autoridad superior:** Constitución (pregunta abierta 21: «¿Qué es un skill, cómo se versiona y cómo se relaciona con
  capabilities?»; «la salida del modelo no es confiable»; «la evaluación va con la implementación»; «no agregar
  infraestructura sin necesidad demostrada»); PRD §6 (`AgentDefinition.skills`); ADR-005; ADR-058 (artefactos
  firmados); ADR-076 (orden de la llamada y caché); ADR-079 (el tiempo depende del número de llamadas al modelo).
- **Adelanta** una parte de R4-L («skills registry») para los agentes de un mismo pack.

## Qué cambió en la revisión 2

| Revisión 1 (2026-12-17) | Revisión 2 | Por qué |
|---|---|---|
| Cinco skills aparte y el resto en `instructions` | **Todo** el texto son skills | Con cinco, corregir cualquier otra regla seguía exigiendo una versión nueva del agente |
| Tabla nueva con estados `candidate`, `active` y `retired` por skill | Un conjunto completo como artefacto firmado de ADR-058, sin tablas nuevas | Lo que se examina junto se firma junto; versiones, firma, vuelta atrás y auditoría ya existen |
| `loadSkills` en `read_capability` y una decisión `load_skill` | Una capability READ, `skills.load` | No cambia el protocolo de decisión ni el kernel |
| Compuertas (`gates`) que rechazan una capability sin su skill | La skill se carga sola con palabras del cliente o al usar su primera capability | Un rechazo cuesta una llamada; cargar antes, ninguna |
| Nunca texto libre del cliente como disparador | Las palabras del cliente sí cargan una skill | Solo agrega reglas propias del agente: no da permisos ni trae texto ajeno |
| Ámbitos `skill.edit` y `skill.activate` | `artifact.curate` y `artifact.sign` | Son los que ya tiene la consola |

## Contexto

- `AgentDefinition.skills` existe desde el primer commit de la plataforma y nadie lo usaba.
- Cada mejora del agente se volvió más texto en `instructions`: la definición web `@49` tiene 50.781 caracteres. El
  modelo los lee completos en cada llamada, también cuando el cliente solo pregunta un horario.
- Corregir una frase exigía una versión nueva del agente: perfiles, pruebas, despliegue y migrar conversaciones. De los
  14 últimos cambios de versión, 9 fueron solo texto.
- **Subir el tope no lo resuelve:** el problema es que todo está en un solo bloque.

## Decisión 1 — Qué es una skill

Un bloque de instrucciones con nombre. Tiene:

| Campo | Qué es |
|---|---|
| `id`, `title` | Un slug único en el conjunto y su nombre para las personas |
| `load` | `always`: va en todas las llamadas. `on_demand`: solo en las conversaciones que la necesitan |
| `when` | En las `on_demand`, una línea de hasta 240 caracteres que dice cuándo hace falta |
| `words` | Comienzos de palabras o frases que la cargan cuando el cliente las escribe (hasta 150) |
| `capabilities` | Capabilities que la cargan cuando el agente las usa (hasta 20) |
| `text` | Las reglas, hasta 10.000 caracteres |

**Dónde va cada cosa:**

| Si es… | Es… |
|---|---|
| un dato que cambia o que hay que consultar (precio, stock, estado de un pedido) | una capability |
| una acción con efecto (cotizar, enviar, registrar) | una capability de escritura, gobernada |
| un hecho estable de la tienda que alguien firma (horario, plazos, garantía) | conocimiento firmado (ADR-076) |
| **cómo** hacer una tarea: qué preguntar, en qué orden, qué no decir | una skill |
| identidad y límites que valen siempre | una skill `always` |

- **Es instrucción, no dato.** Entra con autoridad `AUTHORITATIVE`. Nunca viene del modelo, de un cliente ni de una
  capability.
- **No da permisos.** Las capabilities siguen gobernadas por `capabilityScopes`, las policies y la ejecución gobernada.

## Decisión 2 — El conjunto es un artefacto firmado

- Un **conjunto de skills** es una versión de un artefacto de ADR-058, de tipo `skills.<nombre>` (el agente web usa
  `skills.sales-web`). Contiene todas las skills del agente. No hay tablas ni migraciones nuevas.
- La definición nombra su conjunto en `skills` (por ejemplo `["sales-web"]`). El contrato de ese campo no cambia.
- **Corregir una regla** es crear una versión del conjunto con esa skill cambiada:
  1. se edita en la consola (Decisión 7) o con `npm run skills -- add --file <archivo>`; queda sin firmar;
  2. juega el examen fijo completo contra la versión vigente;
  3. el owner la firma;
  4. los procesos la leen a los 5 minutos y rige desde la llamada siguiente de cada conversación.

  No cambia la versión del agente, no se despliega ni se migran conversaciones.
- **Volver atrás** es firmar la versión anterior: también rige a los 5 minutos.
- **Dos ediciones a la vez no se pisan:** cada versión guarda sobre cuál se construyó, y firmar una hecha sobre una que
  ya no rige se rechaza (`stale_base`).
- **Nunca sin reglas.** La definición conserva su texto completo. Rige ese texto si no hay un conjunto firmado o si la
  función está apagada. Si una lectura falla o la versión no es válida, sigue la última buena y se registra una
  advertencia.
- **Encendido por entorno:** `R4_SALES_SKILLS = off | signed | latest`. `off` es el valor por defecto. `latest` lee la
  versión más nueva sin firma y es **solo para QA**: así se prueba sin que un proceso firme por una persona.
- **Sigue necesitando una versión nueva del agente:** sus capabilities, permisos y límites, el modelo y el protocolo.

## Decisión 3 — Cuándo se carga una skill `on_demand`

Se decide solo con hechos durables de la conversación, así que el mismo estado carga siempre lo mismo:
1. un participante escribió una de sus `words` (sin importar mayúsculas, tildes ni puntuación). Las marcas de la
   plataforma, como `[r4:valoracion-mal]`, cuentan igual;
2. el agente ya usó una de sus `capabilities`;
3. el agente la pidió con `skills.load`, una lectura que no devuelve reglas: su registro hace que la skill entre desde
   el paso siguiente, dentro del mismo turno.

- El agente ve un **índice** con el `id` y el `when` de cada una, generado por la plataforma.
- **Queda cargada** hasta que termina la conversación.
- Las palabras son generosas a propósito. Cargar una de más cuesta unos cientos de tokens; no cargarla cuesta una
  llamada extra o una respuesta sin sus reglas.

## Decisión 4 — Cómo viaja y qué pasa con el caché

- Las skills `always` y el índice son las instrucciones de la llamada.
- Las `on_demand` cargadas cierran el mensaje de sistema, después del conocimiento firmado y las capabilities. El
  prefijo que comparten todas las conversaciones no se acorta, y dentro de una conversación la parte de las skills
  queda en caché desde la segunda llamada.
- **Trazabilidad.** Cada llamada guarda la versión del agente y la del conjunto (por ejemplo `50+skills.v3`), y cada
  skill cargada como un ítem propio del snapshot de contexto (`skill:sales-web.cotizacion`). Con eso se sabe qué reglas
  vio cada respuesta y qué porcentaje de las conversaciones usa cada skill.

## Decisión 5 — Topes

| Qué | Tope |
|---|---|
| Texto de cada llamada: las skills `always` más el índice | El de `instructions` en el contrato |
| Cada skill | 10.000 caracteres |
| Skills de un conjunto | 100 |

Una skill `on_demand` nueva no compite por espacio con las demás.

## Decisión 6 — Cuatro pasos

1. **El mismo texto, en piezas.** `sales-web@50` es la `@49` más el nombre de su conjunto y `skills.load`. El primer
   conjunto tiene cada línea de la `@49` exactamente una vez, repartida por tema; una prueba lo verifica. Con todas
   cargadas, el agente lee lo mismo que hoy.
2. **Cinco se cargan cuando hacen falta:** `cotizacion`, `gimnasio`, `postventa`, `precios-especiales` y
   `mala-valoracion`. El texto de cada llamada baja de 50.781 a menos de 31.000 caracteres.
3. **La consola** las muestra, las edita y las firma (Decisión 7).
4. **Skills nuevas**, una por una y cada una con su examen. Las primeras son tallas, guía por categoría, objeciones y
   cierre. Se escriben en español, para que el owner las lea, corrija y firme. Las que vienen de la `@49` quedan en su
   idioma hasta que cada una se reescriba con su examen.

Reparto del primer conjunto, en caracteres:

| Siempre (28.604) | | Cuando hace falta (22.284) | |
|---|---|---|---|
| `registro` | 4.899 | `gimnasio` | 6.860 |
| `tarjetas` | 4.335 | `cotizacion` | 6.841 |
| `limites` | 3.109 | `postventa` | 4.325 |
| `consultas` | 2.971 | `precios-especiales` | 2.732 |
| `identidad` | 2.920 | `mala-valoracion` | 1.526 |
| `catalogo` | 2.764 | | |
| `despacho` | 2.290 | | |
| `verdad`, `disponibilidad`, `iniciativa`, `modelo-superior`, `datos`, `ofertas` | 5.316 | | |

## Decisión 7 — En la consola

- En la ficha de cada agente, una sección **«Skills»**: nombre, cuándo se carga, tamaño y en qué porcentaje de las
  conversaciones de los últimos 7 días se usó; arriba, la versión vigente, quién la firmó y cuándo.
- **Editar** abre el texto de una skill. Guardar crea una versión sin firmar del conjunto, construida sobre la vigente,
  con el autor y una nota. R4 la valida con el mismo esquema que las pruebas. Necesita `artifact.curate`.
- **Firmar** muestra la diferencia de texto por skill contra la vigente y pide escribir el resultado del examen, que
  queda en la nota de la firma. Necesita `artifact.sign`: solo el owner.
- **Volver a una anterior** está en la misma sección.
- R4 agrega tres rutas: crear una versión de un artefacto `skills.*`, leer una versión con su texto y contar en cuántas
  conversaciones se cargó cada skill. Listar, leer la vigente y firmar ya existen (ADR-058).
- **Fuente de verdad:** el registro de R4. El repositorio guarda la versión con que parte el agente. El texto que se
  edita en la consola no queda en el repositorio público.
- El lienzo va primero, como en cualquier pantalla nueva.

## Decisión 8 — Comparar piezas, no agentes completos

Un cambio se compara cambiando **una** pieza: modelo, instrucciones, skills, conocimiento, herramientas, texto del
módulo o iniciativa. Los límites y permisos no se prueban con clientes.

| Nivel | Responde | Demora |
|---|---|---|
| Examen fijo, dos versiones | ¿se rompió algo? | unos 25 minutos por versión |
| Mismas preguntas reales, respuestas a ciegas | ¿cuál responde mejor? | un día |
| Reparto de conversaciones nuevas | ¿cuál vende o resuelve más? | semanas, según el volumen |

- Con skills, la variante es otra versión del conjunto que difiere en una sola skill. No necesita un perfil derivado
  (corrige la Decisión 3 de ADR-054 para los cambios de texto).
- **Fuera de este ADR:** el reparto de conversaciones nuevas entre dos versiones del conjunto. El lector ya recibe el
  nombre del conjunto; falta que reciba la conversación y que la consola muestre el resultado.

## Efecto en el costo y el tiempo

- **El costo casi no cambia:** unos 5.000 tokens menos por llamada, casi todos a precio de caché, cerca de 8 % del
  costo de entrada.
- **El tiempo casi no cambia:** depende del número de llamadas. `skills.load` suma una, y solo cuando las palabras y las
  capabilities no la cargaron antes.
- **Lo que sí cambia:** en cada llamada el modelo lee poco más de la mitad del texto; hay espacio para skills nuevas; y
  una corrección de texto no exige un despliegue.

## Evaluación

- **Examen fijo** con el modelo real, en tres versiones: la `@49`, el conjunto con todas las skills cargadas (mide el
  reparto) y el conjunto con cinco `on_demand` (mide la carga). Condiciones para pasar a QA:
  - ningún caso que la `@49` aprueba se rompe; si uno falla, se repite en las dos para descartar el azar;
  - llamadas por turno: como máximo 0,10 más; caché: 0,85 o más; tokens de entrada: menos que la `@49`;
  - la skill esperada estaba cargada antes de responder sobre su tema.
- El examen suma casos de gimnasio en casa y de mala valoración antes de medir la carga.
- **Palabras:** se probaron con los mensajes reales de la primera semana del chat. Seis de cada diez conversaciones no
  cargan ninguna skill.
- **Pruebas:** esquema y topes; carga por palabras, por uso y por pedido; cada línea de la `@49` exactamente una vez;
  y, sobre PostgreSQL con el gateway y el worker reales: sin firma, el texto propio; una versión firmada entra sola; una
  skill pedida llega en el paso siguiente; una corrección rige y la anterior vuelve al firmarla.
- **Cada corrección posterior** juega el examen fijo completo contra la versión vigente antes de firmarse.

## Alcance

- **Dentro:** los cuatro pasos para el agente web.
- **Fuera:**
  - WhatsApp, Instagram y Facebook: después de la web, cada uno con su conjunto y su examen;
  - que la consola lance el examen sola;
  - compartir una skill entre agentes: hoy cada conjunto tiene la suya;
  - repartir conversaciones entre dos versiones (Decisión 8).

## Rollback

- **Una corrección:** firmar la versión anterior. Rige a los 5 minutos.
- **Todas las skills:** `R4_SALES_SKILLS=off` y reiniciar el worker. El agente vuelve al texto completo de su definición.
- **El agente:** volver a la versión anterior y migrar las conversaciones abiertas, como siempre.

## Riesgos

| Riesgo | Mitigación |
|---|---|
| El agente responde sin una skill que necesitaba | Palabras amplias, probadas con mensajes reales; el índice con su `when`; el uso de la primera capability; un control por caso en el examen |
| Una corrección rompe otra conducta | El examen completo antes de firmar; volver atrás toma 5 minutos |
| Una corrección cambia las reglas a mitad de una conversación | Se acepta: es lo que hace útil una corrección. El snapshot dice qué versión vio cada respuesta |
| Alguien edita mal un texto en la consola | Guardar nunca lo activa; el esquema valida topes; la firma muestra la diferencia y pide el examen |
| QA lee una versión sin firmar | Solo con `latest`, que es una configuración de QA; producción usa `signed` |
