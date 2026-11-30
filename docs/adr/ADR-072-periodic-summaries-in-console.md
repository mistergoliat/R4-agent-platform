# ADR-072 — Resúmenes semanal y mensual en la consola

- **Identificador:** `R4-CONSOLE-SUMMARIES-01`
- **Estado:** **Propuesto.**
  - Origen: la revisión del cierre del proyecto con el owner, 2026-11-30. El proyecto original comprometió resúmenes
    diario, semanal y mensual e informes periódicos; ninguno existe.
  - Ya resuelto por el owner ese día:
    - Solo dos resúmenes: «yo dejaría el resumen semanal y mensual». El diario no se construye: lo cubre «Hoy».
    - Los informes ejecutivo, de productividad y de oportunidades no son documentos: «deberían ir en la consola», como
      vistas con selector de período. Quedan fuera de este ADR.
    - El tablero «Informes» del lienzo «Consola R4» se publicó el mismo día y el owner pidió seguir: «sigamos con los
      informes».
  - La implementación necesita su OK explícito y la respuesta a las decisiones abiertas. Los despliegues necesitan su
    OK por SHA.
- **Fecha:** 2026-11-30
- **Relacionados:**
  - ADR-049: la consola habla con R4 solo por su API y no tiene base de datos.
  - ADR-051: incidentes y avisos al teléfono (el trabajo programado de alertas es el patrón que se repite aquí).
  - ADR-052: Calidad y Aprendizaje son lecturas deterministas. Un «auditor con modelo» quedó fuera de su alcance.
  - ADR-062 D9: la única lectura de la consola fuera de R4 es el CRM de la mesa de ventas.
  - ADR-067: satisfacción del cliente.

## Contexto

Hoy todo lo que el owner puede saber de una semana lo tiene que ir a mirar: la consola muestra el estado en vivo y nada
queda guardado. Si no entra, no se entera.

Tres hechos técnicos condicionan el diseño:

- **Las lecturas de R4 son ventanas móviles.** `…?days=N` significa «las últimas N × 24 horas hasta ahora», con N de
  1 a 31 (`incidents`, `feedback`, `quality/funnel`, `learning/gaps`). No aceptan una fecha de término.
- **La lectura de la mesa de ventas trae ventanas fijas de 30 días** y una foto del momento. No sabe responder «cuántas
  oportunidades se ganaron la semana pasada».
- **La consola no tiene base de datos** (ADR-049). Sí guarda archivos en el servidor: los registros de sus trabajos y
  el estado de accesos.

## Decisión 1 — Un resumen es un archivo que no cambia

Un resumen es un JSON por período, escrito una sola vez. Contiene:

- el período (inicio y fin, hora de Chile) y cuándo se generó;
- las cifras, en bloques: **Atención**, **Oportunidades**, **Equipo** y **Costo del modelo**;
- un párrafo en español;
- la versión del formato.

**Nunca contiene** texto de conversaciones, nombres, teléfonos ni correos de clientes. Sí puede llevar nombres de
vendedores, que son datos de la empresa.

No se recalcula después. Si una cifra estaba mal ese lunes, el resumen de ese lunes sigue diciendo lo que dijo: es un
registro, no un panel.

## Decisión 2 — Lo arma un trabajo programado de la consola, en el servidor

Un trabajo del host (`ops/host/summary.mjs`, por cron), igual que el de alertas de incidentes de ADR-051:

| Resumen | Cuándo corre (hora de Chile) | Ventana |
|---|---|---|
| Semanal | Lunes 00:05 | `days=7` |
| Mensual | Día 1, 00:05 | `days` = días del mes que terminó (28 a 31) |

- **Por qué a las 00:05.** Las lecturas son ventanas móviles, así que la ventana solo calza con la semana o el mes si
  el trabajo corre en el borde. El desfase es de cinco minutos y se acepta.
- **Qué lee.** Solo lo que la consola ya puede leer: las rutas de R4 de su lista permitida, con su credencial de
  lectura, y la lectura del CRM de la mesa. No abre ninguna base de datos ni ninguna ruta nueva de R4.
- **Una sola vez.** Si el archivo del período ya existe, no lo reescribe. Correrlo dos veces no cambia nada.
- **Si una fuente no responde.** Reintenta tres veces, cada 20 minutos. Si sigue sin responder, el resumen sale con
  ese bloque marcado «sin datos». Nunca escribe ceros en lugar de un dato que no pudo leer.

## Decisión 3 — Se guardan como archivos, sin base de datos

`~/r4-console/summaries/semana/<AAAA-MM-DD>.json` y `…/mes/<AAAA-MM>.json`, con permisos 600.

- Es la misma forma en que la consola ya guarda los registros de sus trabajos. No es un caché: nada lo regenera.
- Pesan poco (un año son unos 60 archivos chicos) y no se borran.
- **No tienen respaldo propio.** Si el servidor se pierde, se pierden. Queda como decisión abierta.

## Decisión 4 — Las cifras son consultas fijas; el párrafo lo escribe el modelo y se valida

**Las cifras** se calculan con funciones puras sobre las respuestas de R4 y de la mesa. Se prueban con respuestas
sintéticas.

**El párrafo** resume esas cifras en tres a cinco frases:

- El modelo recibe solo el JSON de cifras y una instrucción fija. Nunca recibe conversaciones.
- Su salida es no confiable. Antes de guardarla se comprueba que:
  - sea texto plano de hasta 600 caracteres;
  - **todo número que aparezca en el párrafo exista en las cifras.**
- Si no pasa la comprobación, si el modelo falla o si no hay llave configurada, se guarda un párrafo de plantilla,
  armado con las mismas cifras. El resumen sale igual.
- El párrafo nunca modifica una cifra. En pantalla va rotulado «escrito por IA», con la regla: si el párrafo y una
  cifra no coinciden, vale la cifra.
- No se guarda el razonamiento del modelo, solo el párrafo aceptado y si vino del modelo o de la plantilla.

Son unas cinco llamadas al mes (cuatro o cinco semanales y una mensual).

## Decisión 5 — La mesa de ventas entrega cifras por período

La lectura `GET /api/console/crm` acepta `?days=N` (1 a 31) y agrega un bloque `period`:

- oportunidades creadas, ganadas y perdidas en la ventana, con los motivos de pérdida;
- vencidas que llegaron al supervisor en la ventana;
- por vendedor: cuántas tomó, cuántas ganó y cuántos días entró a la app.

Sigue siendo la única lectura de la consola fuera de R4 (ADR-062 D9), la misma ruta y solo lectura.

Dos cosas que la mesa no registra hoy y este bloque necesita:

- **Cuándo se avisó al supervisor.** Hoy guarda para qué plazo avisó, no cuándo. Hay que registrarlo como evento de
  la oportunidad.
- **«En riesgo»** se calcula al leer (no se guarda), así que el resumen lleva la foto del momento en que corre.

## Decisión 6 — La pantalla «Informes» y el aviso

- **Pantalla `/informes`**, en «Mejora continua»: la lista de resúmenes a la izquierda y el resumen elegido a la
  derecha, con selector semanal o mensual. Es el tablero «Informes · resumen semanal y mensual» del lienzo.
- **Aviso al teléfono** por el mismo canal de las alertas (ntfy), con enlace al resumen. Llega a las 08:00, no a las
  00:05 en que se genera. Lleva una frase sin cifras de clientes.
- Un bloque «sin datos» se muestra como tal, con el motivo.

## Fases

| Fase | Qué | Dónde |
|---|---|---|
| I1 | La mesa entrega el bloque `period` y registra el evento de escalamiento | `pesaschile-sales-desk` |
| I2 | El trabajo programado, las cifras, el archivo y el párrafo de plantilla | `r4-console` |
| I3 | La pantalla `/informes` y el aviso de las 08:00 | `r4-console` |
| I4 | El párrafo escrito por el modelo, con su validación | `r4-console` |

Con I1 a I3 el resumen ya existe y llega, con párrafo de plantilla. I4 se puede activar después sin cambiar nada más.

R4 Core no cambia: ninguna tabla, ninguna ruta, ningún concepto nuevo.

## Evaluación (va con la implementación)

- **Cifras:** pruebas unitarias con respuestas sintéticas de cada fuente, incluidas una ventana vacía y una fuente
  caída («sin datos», nunca cero).
- **Párrafo:** casos donde el modelo inventa un número, cambia una cifra, se pasa del largo o devuelve otra cosa que
  texto. En todos debe salir la plantilla.
- **Una sola vez:** correr el trabajo dos veces para el mismo período deja un solo archivo, sin cambios.
- **Mesa:** el bloque `period` contra una base desechable con filas sintéticas, en ventanas de 7 y de 31 días.
- **Privacidad:** una prueba que falla si el archivo de un resumen contiene un teléfono, un correo o texto de una
  conversación.

## Decisiones abiertas del owner

1. **El párrafo con IA.** Necesita una llave del modelo para este trabajo. Recomendación: una llave propia, guardada
   en `~/.config/r4/secrets/`, con tope de US$1 al mes. La alternativa es partir solo con el párrafo de plantilla
   (fases I1 a I3) y decidir I4 después.
2. **Hora y destinatario del aviso.** Recomendación: 08:00, solo al owner.
3. **Respaldo de los resúmenes.** Hoy no tendrían. Recomendación: sumarlos al respaldo del servidor cuando exista
   uno; mientras tanto, aceptar el riesgo.

## Fuera de alcance

- El resumen diario (decisión del owner: lo cubre «Hoy»).
- Los informes ejecutivo, de productividad y de oportunidades: son vistas de la consola con selector de período.
- Enviar el resumen por correo.
- Tres bloques que el tablero muestra como «se agregan cuando existan»: temas con más preguntas sin resolver,
  productos más pedidos sin stock, y venta neta por vendedor contra su meta. Cada uno depende de otro trabajo.

## Consecuencias

- Se cierran cuatro entregables del proyecto original: generación automática de resúmenes, resumen semanal y resumen
  mensual; el resumen diario queda cubierto por «Hoy» por decisión del owner.
- La consola gana un trabajo programado más y una carpeta de archivos. Sigue sin base de datos.
- La lectura de la mesa crece con un parámetro y un bloque; la regla de «una sola lectura fuera de R4» no cambia.
- El modelo entra a la consola por primera vez, acotado: solo cifras de entrada, solo un párrafo validado de salida.
