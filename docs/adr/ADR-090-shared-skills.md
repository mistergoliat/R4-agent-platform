# ADR-090 — Skills que se crean en la consola y se asignan a los agentes

- **Identificador:** `R4-SHARED-SKILLS-01`
- **Estado:** **Propuesto.** Implementado en la rama `feat/shared-skills` para el Probador (ADR-089). No cambia nada de lo
  que atiende clientes.
- **Fecha:** 2026-12-23.
- **Mandato:** el dueño, 2026-12-23: «que las skills se van creando dentro de la consola y que se le pueden asignar a los
  distintos agentes».
- **Relacionados:** ADR-058 (artefactos firmados), ADR-085 (skills), ADR-088 (una voz por marca), ADR-089 (el Probador).
  Amplía ADR-085, que dejaba fuera compartir una skill entre agentes.

## Contexto

- ADR-085 dejó las skills de un agente en **un solo conjunto con una sola versión**: sirve para las reglas de ese agente,
  que se examinan juntas. Agregar una skill nueva pasaba por el código.
- Hoy hay seis agentes (el chat web, Instagram y Facebook de la tienda, y tres marcas). Cinco no usaban skills: todo su
  texto va en cada mensaje.
- Hay instrucciones que valen para varios a la vez (cómo elegir una talla, qué hacer con un reclamo). Copiarlas en cada
  conjunto obliga a corregirlas seis veces.

## Decisión 1 — Una skill compartida es un artefacto propio

Cada una es un artefacto de clase `skill.<id>`, con sus versiones y su autor: nombre, cuándo la necesita la conversación,
las palabras del cliente que la cargan, el texto y **la lista de agentes que la usan**. Los conjuntos de ADR-085
(`skills.<agente>`) no cambian.

- Asignarla a un agente o quitársela es una versión nueva con otra lista. Queda escrito quién lo hizo y cuándo.
- Volver atrás es guardar el texto de una versión anterior. Sin agentes, nadie la usa: un artefacto no se borra.
- No hay tablas nuevas.

## Decisión 2 — Siempre entra solo cuando hace falta

Una skill compartida es `on_demand`. Lo que va en todas las llamadas es el texto propio de cada agente (su Prompt): si una
instrucción vale siempre, va ahí. El dato de la tienda (un horario, un plazo) va en Knowledge (ADR-076) y cómo habla una
marca va en su voz (ADR-088).

## Decisión 3 — Un agente corre con sus piezas y las que le asignaron

El conjunto de cada llamada es el propio del agente más las compartidas que lo nombran. Desde ahí todo es ADR-085: el
índice de una línea por skill, la carga por palabras, por la herramienta usada o porque el agente la pide (`skills.load`), y
la traza de cuál entró. Una compartida con el mismo nombre que una propia toma su lugar: así se puede llevar una skill del
chat web a la biblioteca sin tocar código.

## Decisión 4 — Los agentes de Instagram y Facebook pueden usar skills

`sales-instagram@6`, `sales-facebook@6` y la versión 2 de cada marca son la versión de ADR-088 más `skills.load`. Texto,
capacidades, dominios y política son los mismos: sin skills asignadas responden igual que antes. Una prueba de contrato lo
exige.

## Decisión 5 — Empieza en el Probador

La biblioteca vive en la base del Probador, y su versión más nueva es la que se prueba: guardar sirve de inmediato para el
próximo mensaje. Tres rutas para la consola: la lista con sus agentes, una skill con su historial y guardar la siguiente
versión.

- Dos personas no se pisan: si alguien guardó antes, la segunda recibe `409` y vuelve a leer.
- Solo se asigna a un agente que puede usar skills.
- Una conversación nunca mezcla dos textos (ADR-089 D4): si cambian las skills de un bot, la siguiente es nueva.
- Quién puede crear y asignar lo decide la consola, como el resto de sus pantallas.

## Lo que sigue, con su propio OK

Llevarlas a los clientes. La consola crea la versión en la base de producción con la misma ruta de ADR-085, el dueño la
firma y el worker de cada agente lee solo lo firmado: su conjunto más las compartidas firmadas que lo nombran. La traza de
cada respuesta debe llevar además la versión de cada compartida. Una skill nueva del chat web pasa antes por el examen fijo.

## Consecuencias

- Una corrección compartida se escribe una vez y vale para todos los agentes que la usan. También un error: por eso se ve
  en la misma pantalla qué agentes la usan.
- Las skills compartidas no forman parte de la versión única del conjunto de ADR-085: lo que se firma junto es cada skill
  con sus agentes, no la combinación completa. El examen de un agente se corre con la combinación que va a usar.

## Pruebas

`tests/integration/trial-chat.test.ts` (base real, modelo con guion): crear y asignar, que entre solo cuando hace falta (por
lo que escribe el cliente y porque el agente la pide), la otra red de la misma marca, dos personas a la vez, una con el
nombre de una propia, quitarla y leer una versión anterior. `tests/contract/sales-brand-voices.test.ts`: la decisión 4.
`tests/unit/context-compiler/skills.test.ts`: el formato.
