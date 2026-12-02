# ADR-077 — Temperatura del contacto y seguimiento cuando hubo interés sin cotización

- **Identificador:** `R4-SALES-LEAD-TEMPERATURE-01`
- **Estado:** **Propuesto**, con la fase T1 (medir) autorizada por el owner el 2026-12-02 («dale con medir»). Las
  fases T2 a T4 necesitan su autorización explícita.
- **Fecha:** 2026-12-02.
- **Mandato:** owner, 2026-12-02.
  - Sobre el seguimiento de las 23 horas: debe salir «cuando hay interés también», no solo cuando hubo cotización.
  - Sobre qué es interés: «cualquier cosa que sea interés como preguntar cualquier cosa de un producto»; «habrá que
    revisar cómo se clasifican los leads y su temperatura».
- **Autoridad superior:** Constitución («la salida del modelo no es confiable»; «las escrituras requieren ejecución
  gobernada»; «la evaluación va con la implementación»); ADR-055 (contacto por iniciativa propia); ADR-062 (CRM en la
  mesa de ventas); ADR-047 (cierre por inactividad).
- **Modifica:**
  - ADR-055, secuencia de seguimiento: agrega una segunda fuente, para conversaciones sin cotización.
  - ADR-062, registro de la conversación en la mesa: agrega la temperatura.

## Contexto

- **El seguimiento automático solo existe con cotización.** La fuente de candidatos parte de las cotizaciones emitidas:
  una conversación sin cotización no produce ninguna fila, por mucho interés que haya mostrado el cliente.
- **La conversación ya queda clasificada.** El agente entrega intención, segmento, complejidad, resumen y productos.
  Aparte, el paquete de ventas calcula **señales** desde lo que quedó registrado, nunca desde lo que dice el modelo:
  vio la ficha de un producto, se le armó una propuesta, cotizó un despacho a una comuna, se le emitió una cotización,
  pasó a una persona.
- **No existe una temperatura.** Nada dice cuán cerca de comprar está un contacto. La mesa ordena «para contactar hoy»
  por riesgo y por tiempo dormido, no por interés.
- **El resultado hoy:** quien preguntó por un producto y no llegó a cotizar no recibe nada. Si nadie toma la
  conversación, se duerme.

## Decisión 1 — La temperatura sale de las señales registradas

Tres niveles. Se calculan con una regla fija sobre las señales y la intención. El modelo no opina.

| Temperatura | Regla |
|---|---|
| **Caliente** | Hay cotización, o hay despacho cotizado a una comuna junto con un producto visto |
| **Tibio** | Hay un producto visto y además una de estas: una propuesta armada, un presupuesto declarado, o una segunda consulta por el mismo producto |
| **Frío** | Hay un producto visto y nada más |
| **Sin temperatura** | Intención «sin intención», postventa o servicio; o ninguna señal |

- **Solo sube.** Dentro de una conversación la temperatura nunca baja. El silencio del cliente no la cambia: para eso
  existen «dormida» y «en riesgo» (ADR-062).
- **Dos señales son nuevas:** presupuesto declarado y segunda consulta por el mismo producto. Se calculan igual que las
  demás, desde observaciones registradas.
- **Es una regla, no un puntaje.** Un puntaje entrenado necesita ventas confirmadas por contacto, que todavía no hay.

## Decisión 2 — La calcula el paquete de ventas; Core no cambia

- **Un solo dueño de la regla:** el paquete de ventas calcula la temperatura y la envía en el registro de la
  conversación, junto a las señales. La mesa la guarda como llega y nunca la recalcula.
- **R4 Core no conoce la temperatura.** Es un concepto de ventas, como cotización u oportunidad.
- **La mesa** la muestra en la oportunidad y la usa para ordenar: primero «en riesgo», después calientes, tibias y
  dormidas.

## Decisión 3 — Seguimiento sin cotización: un mensaje, una vez

Una segunda fuente del paquete de ventas para el propósito de seguimiento (ADR-055, Decisión 4).

- **Candidatos:** conversaciones tibias o frías, sin cotización, con la tarea en espera del cliente.
- **Cuándo:** la misma ventana del primer paso de ADR-055, entre las 18 h y las 23 h 30 desde el último mensaje del
  cliente, dentro del horario. Sale con la ventana de 24 h abierta: no necesita plantilla del proveedor.
- **Cuántos:** uno. No hay segundo mensaje sin cotización.
- **Texto fijo del paquete,** distinto por temperatura. Nombra el producto de la observación registrada, nunca un
  precio ni una promesa de stock.
- **Pasa por la misma compuerta de contacto:** tope de frecuencia, separación mínima, baja voluntaria, horario y
  apagado de emergencia. Nada de eso cambia.
- **Nunca sale si:**
  - la conversación tiene cotización: manda la secuencia de ADR-055;
  - una persona tomó la conversación o es dueña de la oportunidad: el seguimiento es de esa persona;
  - el contacto no tiene temperatura.

## Decisión 4 — Primero se mide, después se escribe

- La regla se corre en sombra sobre conversaciones ya registradas, sin enviar nada.
- El informe dice cuántas conversaciones caen en cada nivel y cuántas de cada nivel llegaron a cotización y a venta.
- Las reglas de la Decisión 1 se ajustan con ese informe antes de encender ningún mensaje.

## Fases

| Fase | Qué | Dónde |
|---|---|---|
| T1 | Un informe de solo lectura: la regla aplicada a las señales que la mesa ya guarda de cada conversación. No se envía ni se muestra nada | Mesa |
| T2 | Las dos señales nuevas; la temperatura viaja en el registro; etiqueta y orden en la mesa; conversión por temperatura en la consola | Paquete, mesa y consola |
| T3 | La segunda fuente de seguimiento, en sombra: decide y registra, no envía | Paquete de ventas |
| T4 | Seguimiento sin cotización activo | Paquete de ventas |

T1 no depende de nada nuevo. T3 necesita los textos aprobados por el owner.

**Resultado de T1 al 2026-12-02.**
- La mesa ya guarda, por conversación, la intención y cuatro de las señales. La regla se puede medir sobre eso sin
  tocar el paquete de ventas: el informe es una consulta de solo lectura que se corre a mano.
- Mientras solo se mide, «tibio» es un producto visto más una propuesta. Las dos señales nuevas pasan a T2: se
  construyen si los primeros números reales muestran que hacen falta para separar tibio de frío.
- **Todavía no hay con qué ajustar la regla.** Los canales siguen en piloto y casi todas las conversaciones son de
  prueba. El informe corre y clasifica, pero su resultado no dice nada sobre clientes.
- La medición empieza sola cuando un canal se abra a clientes: no hay que construir nada más para eso.

## Evaluación (va con la implementación)

- **Temperatura, con una tabla de casos sintéticos y su resultado esperado:**
  - cada nivel con su combinación mínima de señales;
  - una conversación que sube de frío a tibio y a caliente, y nunca baja;
  - «sin intención», postventa y servicio, con y sin señales: sin temperatura;
  - el texto del modelo no cambia el resultado con las mismas observaciones.
- **Seguimiento sin cotización:**
  - con cotización, sale la secuencia de ADR-055 y no esta;
  - con una persona dueña, no sale;
  - baja voluntaria, tope y separación mínima: no sale, y queda el motivo;
  - fuera de la ventana o del horario: no sale, y queda registrado;
  - nunca sale dos veces para la misma conversación.
- **Repetibilidad:** las mismas observaciones dan la misma temperatura.
- **En sombra, antes de T4:** el informe de T1 y una muestra de decisiones de T3 revisada a mano.

## Decisiones abiertas del owner

1. **Las reglas de cada nivel** (Decisión 1), antes de medir. Recomendación: partir con estas y ajustar con T1.
2. **Los textos** del mensaje tibio y del frío.
3. **Canales:** solo los que tienen ventana de 24 h. El chat web no tiene cómo escribirle al visitante que se fue.

## Fuera de alcance

- Campañas a quienes compraron antes: es del motor de oportunidades, no de este seguimiento.
- Un puntaje calculado por un modelo.
- Usar el historial de compras para la temperatura.
