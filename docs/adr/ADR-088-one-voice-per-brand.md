# ADR-088 — Una voz por marca en los mensajes directos de Instagram y Facebook

- **Identificador:** `R4-BRAND-VOICES-01`
- **Estado:** **Propuesto.** Implementado en la rama `feat/brand-voices` y probado con el modelo real en la base de
  examen. Sin desplegar y sin ninguna cuenta conectada: cada paso necesita el OK del dueño.
- **Fecha:** 2026-12-22.
- **Mandato:** el dueño, 2026-12-22: crear las personalidades de los agentes de Pesas Chile, HWM, Obelix y las marcas, y
  sus versiones en R4 «pensando en instagram y facebook, donde la imagen de marca predomina».
- **Relacionados:** ADR-053 (un agente por canal), ADR-060 (mensajes directos de Meta), ADR-062 (registro en la mesa),
  ADR-076 (conocimiento firmado), ADR-085 (skills).

## Contexto

- ADR-060 dejó dos agentes para los mensajes directos, uno por red, los dos con la voz de la tienda.
- Además de la tienda hay tres marcas con cuenta: HWM, Obelix y Promachine. Hablan distinto a la tienda, a propósito: la
  tienda habla desde una persona; las marcas hablan desde el producto.
- Si las cuatro cuentas responden igual, la marca se pierde justo donde más pesa: en la conversación.

## Decisión 1 — La marca es el agente; la red es un bloque

| Agente | Cuentas | Perfiles |
| --- | --- | --- |
| `sales-instagram@5` | Instagram de Pesas Chile | `sales-instagram@5` |
| `sales-facebook@5` | Facebook de Pesas Chile | `sales-facebook@5` |
| `brand-hwm@1` | Instagram y Facebook de HWM | `brand-hwm-instagram@1`, `brand-hwm-facebook@1` |
| `brand-obelix@1` | Instagram y Facebook de Obelix | `brand-obelix-instagram@1`, `brand-obelix-facebook@1` |
| `brand-promachine@1` | Instagram y Facebook de Promachine | `brand-promachine-instagram@1`, `brand-promachine-facebook@1` |

Pesas Chile conserva un agente por red (decisión del dueño, 2026-11-25): en Instagram es primero compañero de
entrenamiento, en Facebook es asesor. Una marca es la misma en las dos redes, así que es un solo agente.

## Decisión 2 — Solo cambia el texto

Las capacidades, los dominios y la política de cada perfil son los de `@4` de su red: catálogo y despacho de solo
lectura, consultas al equipo sin pausar y el registro en la mesa de ventas. No cotiza, no arma carros y no cobra.

La voz nunca afloja una regla. Las cinco comparten el mismo bloque: no inventar precios ni stock, no dar descuentos, no
hacerse pasar por persona, no pedir datos, no dar indicaciones de salud. Una prueba de contrato lo exige para cada texto.

## Decisión 3 — Qué hace distinta a una cuenta de marca

- **La distancia está en la forma, nunca en la ayuda.** Responde completo, sin emojis, exclamaciones ni frases de
  atención.
- **Solo recomienda su marca.** El catálogo entrega la marca de cada producto y el agente la confirma antes de nombrarlo.
  No nombra ni compara otras.
- **El precio va solo si lo piden**, y el producto se compra en Pesas Chile, con el enlace.
- **Un reclamo se responde en serio**, sin líneas de marca, con el contacto de Postventa.
- **Los hechos de la marca** (eventos, colecciones, servicios) están escritos en su voz. Lo que no está se consulta.

## Decisión 4 — El texto está en un solo archivo, por piezas

`agents/sales/skills/social.skills.json` usa el formato de ADR-085. Cada agente es una lista de piezas: su voz, las
reglas de cuenta de marca si corresponde y las reglas comunes. Una corrección de las reglas comunes se escribe una vez.

- Las voces y las reglas de marca están en español, para que Marketing las lea y las corrija sin traducción.
- Una voz se enseña con respuestas de ejemplo a situaciones de todos los días (un saludo, un elogio, «está más barato en
  otra parte», un dolor, «¿eres un bot?»), no con adjetivos. Sin ellas las tres marcas contestaban con definiciones.
- Los ejemplos cubren también las respuestas que informan (una rutina, un consejo, un contacto): ahí la voz se perdía
  aunque el saludo sonara bien. Y dicen que lo contado por la persona del ejemplo nunca se le atribuye a quien escribe.
- La prueba de contrato fija la huella de cada texto. Un texto distinto exige una versión nueva y repetir su examen.
- Cuando las skills firmadas de ADR-085 estén en uso, estas piezas pasan a ese registro y se corrigen desde la consola.

## Antes de conectar una segunda cuenta

Hoy R4 atiende una sola cuenta de Instagram y una página de Facebook. Con dos cuentas de la misma red en una misma base:

1. **El despacho reclama por canal, no por cuenta** (`claimNextOutbound`). La pasarela de una marca puede tomar la
   respuesta de otra; el adaptador la rechaza por cuenta ajena y la persona no recibe nada. Hay que reclamar por canal y
   cuenta.
2. **Cada cuenta es una pasarela y un trabajador.** Cuatro marcas en dos redes son dieciséis procesos y no caben en el
   servidor actual. Hace falta que una pasarela y un trabajador atiendan varias cuentas.
3. **Los avisos automáticos de la plataforma** (una falla, o una consulta sin respuesta escrita) llevan la voz de la
   tienda. Una cuenta de marca necesita los suyos.
4. **La cuenta de Instagram se conecta por su página de Facebook** (ADR-060): cada marca necesita la suya, con sus tres
   parámetros.

Nada de esto se implementa aquí.

## Evaluación

- **Contrato** (`tests/contract/sales-brand-voices.test.ts`): la huella de cada texto; las reglas que ninguna voz
  afloja; una marca nunca se nombra como otra ni como Pesín; capacidades, dominios, canal y política iguales a `@4`.
- **Modelo real**, en la base de examen: las mismas 48 conversaciones para cada cuenta (52 respuestas), por el camino
  completo: webhook firmado, pasarela, trabajador, catálogo y despacho reales, API de Meta simulada.
- **Prueba a ciegas:** otro modelo, que solo conoce el retrato de cada marca, recibe las respuestas sin nombres y
  dice de quién es cada una. Se hace con doce preguntas que nunca se usaron para corregir los textos.
- **Resultado de la ronda final:** 260 respuestas, todas contestadas, con una mediana de 3,3 s. Ese lector asignó bien 45
  de 48 respuestas (al azar serían 12) y prefirió la voz nueva de Pesas Chile en 15 de 20 conversaciones, la de `@4` en 4 y
  empató 1.
- **Límite conocido:** en los consejos generales (desde qué peso usar cinturón, entrenar de noche, qué comer antes) las
  cuatro cuentas todavía se parecen. Es lo primero que conviene afinar en la próxima versión de los textos.
- **Arreglo que vale para todos los canales:** el modelo escribía opciones de consulta de más de 60 caracteres, que el
  contrato rechaza; dos seguidas botan el turno y la persona recibe el aviso de falla. Le pasó también a `@4`. El texto
  ahora dice el límite. La próxima versión de la web debe decirlo también.

## Fuera de alcance

- Comentarios en publicaciones (ADR-060 M2) y creación de contenido.
- Personalidad propia para las demás marcas del catálogo: se atienden desde Pesas Chile.
