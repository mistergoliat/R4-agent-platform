# ADR-086 — Iniciativa del agente: próximo paso, revisión diaria, preparación, invitaciones y aprendizaje

- **Identificador:** `R4-INITIATIVE-01`
- **Estado:** **Propuesto.** El owner autorizó el 2026-12-21 escribirlo, construir las cinco partes y probarlas en QA
  («dale, aunque podrías darle no más con el desarrollo de los 5. Cosa de dejar todo andando, probar en QA y ver qué
  vale la pena y qué no desplegar»). Producción necesita otra autorización, por parte.
- **Fecha:** 2026-12-21.
- **Autoridad superior:** Constitución («la salida del modelo no es confiable»; «las escrituras requieren ejecución
  gobernada»); ADR-055 (compuerta de contacto); ADR-077 (el agente escribe el seguimiento); ADR-058 (versiones firmadas).

## Contexto

- El agente responde bien, pero no retoma una conversación por su cuenta. En el chat web nada sale cuando el visitante
  se va: ADR-077 solo cuenta cuántos seguimientos habrían salido.
- El límite de Meta (escribir primero después de 24 h) no existe en el chat web. El módulo ya pregunta por mensajes
  nuevos desde cualquier página de la tienda y avisa a R4 que el visitante volvió.
- El contrato permite que el agente se agende solo (`WAIT_UNTIL`), pero ese despertar no pasa por la compuerta de
  contacto. No se usa para esto.

## Decisión 1 — Una sola puerta

Todo mensaje por iniciativa propia sale por la compuerta de ADR-055. El agente no se agenda a sí mismo: **anota** su
próximo paso como dato, y la fuente de iniciativa lo despierta. El turno que abre la plataforma queda retenido y se
revisa antes de salir (mecanismo de ADR-077 T4).

Core gana solo dos cosas genéricas:

- **Entrega de un turno de contacto:** `required` (la de ADR-077: si falla, sale el texto de referencia), `optional`
  (callarse es una respuesta válida) o `never` (el turno trabaja y nada sale).
- **Retención por la fuente:** un candidato puede pasar la compuerta y no salir, con el motivo registrado (grupo de
  control).

## Decisión 2 — Las cinco partes, cada una con su interruptor

| Parte | Qué hace | Interruptor |
|---|---|---|
| 1. Próximo paso | Al terminar, el agente anota qué falta y cuándo volver (`sales.next_step.set@1`). A esa fecha se abre un turno | `step` y la versión del agente que tiene la capacidad |
| 2. Revisión diaria | Una vez al día, las conversaciones abiertas con interés, ordenadas por cercanía a comprar, con un tope de turnos | `review` |
| 3. Preparación | Cuando la conversación queda en pausa, el agente adelanta trabajo: reemplazo, despacho, consulta al equipo. Nada sale | `prepare` |
| 4. Invitaciones | Una invitación por producto, escrita de antemano y revisada con reglas fijas. El módulo la muestra; sin ella usa la de siempre | `R4_WEB_INVITATIONS` |
| 5. Aprendizaje | Un informe compara contactados con el grupo de control y propone cambios a la guía de iniciativa. Una persona los firma | `R4_WEB_INITIATIVE_GUIDE` |

Además, `return` abre un turno cuando el visitante vuelve a la tienda, y una respuesta del equipo a una consulta hecha
durante la preparación también lo abre.

Las invitaciones (`sales-invitations`) y la guía (`sales-initiative-guide`) son Artefactos versionados (ADR-058). Sus
interruptores aceptan `off` (por defecto), `signed` (la última versión firmada) y `latest` (la más nueva, aunque no esté
firmada: solo para un ambiente de prueba). El gateway web entrega las invitaciones al borde del chat por
`POST /r4/v1/invitations`, firmado igual que el aviso de presupuesto: cuando cambian y una vez por hora.

El comando `npm run initiative` tiene tres usos, y ninguno activa nada:

- `invitations`: escribe las invitaciones que faltan, desde los nombres del grafo de productos firmado.
- `report`: contactados, grupo de control y los que el agente prefirió no contactar: cuántos respondieron, cotizaron o
  pidieron la baja. Las compras no están en R4: se cruzan con el módulo de la tienda.
- `learn`: propone una guía nueva desde esos resultados. Con menos de 30 conversaciones contactadas no propone nada.

**El cliente que escribe va primero.** Nunca hay más de dos turnos de iniciativa a la vez, porque los atiende el mismo
proceso que responde a los clientes.

**Turno que falla.** El primer fallo de un turno `optional` o `never` se reintenta una vez y no llama a una persona. El
segundo queda como cualquier corrida fallida.

## Decisión 3 — Qué no puede hacer

- Escribir a quien pidió la baja, fuera de horario, sobre el tope o mientras atiende una persona: lo decide la compuerta.
- Tomar iniciativa con una consulta abierta: la respuesta que el cliente espera quedaría retenida.
- Retomar una conversación de postventa o que ya tomó una persona.
- Mencionar montos o descuentos. Solo menciona disponibilidad si leyó el catálogo en ese mismo turno.
- Cambiar su propia guía: solo propone.

## Decisión 4 — Modos

`R4_WEB_INITIATIVE` = `off` (por defecto), `draft` (el agente escribe, se registra y nada sale) o `active`. Necesita
además la compuerta activa (`R4_PROD_CONTACT_MODE`); apagarla apaga todo. Las partes se eligen en
`R4_WEB_INITIATIVE_PARTS`, el grupo de control en `R4_WEB_INITIATIVE_HOLDOUT_PERCENT` y el tope diario de turnos en
`R4_WEB_INITIATIVE_DAILY_TURNS`. Los tiempos son 45 minutos para preparar, 3 horas para considerar que volvió y 18 horas
para la revisión. `R4_WEB_INITIATIVE_WAITS_MINUTES` los cambia (sirve para probar sin esperar un día).

## Decisión 5 — Duración del caso web

La ventana de texto libre del chat web es la vida de la sesión del visitante: 7 días. Para que el agente pueda volver,
el caso no se cierra antes (`R4_PROD_CASE_IDLE_CLOSE_HOURS` del gateway web).

## Cómo se decide qué queda

- Las ventas de los contactados contra el grupo de control.
- Las bajas y los que dejan de responder.
- El costo del modelo por conversación.

## Decisiones abiertas del owner

1. El tope en el chat web: se parte con el de WhatsApp (1 cada 3 días, 4 cada 30 días).
2. Si el mensaje web lleva la línea de baja. Las palabras de baja funcionan igual.
3. El horario de la compuerta también vale cuando el visitante está en la tienda: si vuelve de noche, el agente no escribe.
4. El correo para quien no vuelve a la tienda queda fuera de este ADR.
