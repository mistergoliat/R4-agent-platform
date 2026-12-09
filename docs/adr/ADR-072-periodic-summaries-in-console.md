# ADR-072 — Resúmenes semanal y mensual en la consola

- **Identificador:** `R4-CONSOLE-SUMMARIES-01`
- **Estado:** **Propuesto, revisado 2026-12-09.**
  - Origen: la revisión del cierre del proyecto con el owner, 2026-11-30. El proyecto original comprometió resúmenes
    diario, semanal y mensual e informes periódicos; ninguno existía.
  - Resuelto por el owner el 2026-11-30:
    - Solo dos resúmenes: «yo dejaría el resumen semanal y mensual». El diario no se construye: lo cubre «Hoy».
    - Los informes ejecutivo, de productividad y de oportunidades no son documentos: «deberían ir en la consola», como
      vistas con selector de período.
  - Resuelto por el owner el 2026-12-09 («dale con tus propuestas», «dale con tus recomendaciones»), sobre el tablero
    «Consola-Resumenes-Periodo» del lienzo «Consola R4»:
    - Los resúmenes viven dentro de «Resumen ejecutivo», con selector de período. No hay pantalla aparte.
    - **Solo cifras.** Sin párrafo escrito por un modelo, sin aviso al teléfono y sin correo.
    - Cada período cerrado se guarda tal cual y no cambia después.
    - Un cierre que no se pudo guardar queda sin guardar. La venta de SAP del último día del mes puede no estar, y el
      resumen lo indica.
    - Los resúmenes guardados entran al respaldo nocturno de la consola.
  - Los despliegues necesitan el OK del owner por SHA.
- **Fecha:** 2026-11-30, revisado 2026-12-09
- **Relacionados:**
  - ADR-049: la consola habla con R4 solo por su API y no tiene base de datos.
  - ADR-052: Calidad y Aprendizaje son lecturas deterministas.
  - ADR-062 D9: la única lectura de la consola fuera de R4 es el CRM de la mesa de ventas.
  - ADR-067: satisfacción del cliente.

## Contexto

Lo que el owner sabe de una semana lo tiene que ir a mirar: la consola muestra el estado en vivo y nada queda
guardado.

Tres hechos técnicos condicionan el diseño:

- **Las lecturas de R4 son ventanas móviles.** `…?days=N` significa «las últimas N × 24 horas hasta ahora», con N de
  1 a 31. No aceptan una fecha de término.
- **La lectura de la mesa de ventas también es una ventana hasta ahora** (`?days=N`).
- **La consola no tiene base de datos** (ADR-049). Sí guarda archivos en el servidor: los registros de sus trabajos y
  el estado de accesos.

Como ninguna fuente sabe responder «la semana pasada», un período cerrado solo se puede medir en el momento en que
cierra.

## Decisión 1 — Un resumen cerrado es un archivo que no cambia

Un JSON por período, escrito una sola vez, con el período (inicio y fin, hora de Chile), cuándo se guardó, las cifras
y la versión del formato.

- **Solo cifras.** Ningún texto generado.
- **Nunca contiene** texto de conversaciones, teléfonos ni correos de clientes. Sí puede llevar nombres de vendedores,
  que son datos de la empresa.
- **No se recalcula.** Si una cifra estaba mal ese lunes, el resumen de ese lunes sigue diciendo lo que dijo: es un
  registro, no un panel.

## Decisión 2 — Lo guarda la consola en producción, justo al cerrar

- La consola en producción revisa cada 5 minutos si cerró un período: **semana** el lunes 00:00 y **mes** el día 1
  00:00, hora de Chile (horario de verano e invierno incluidos).
- Dentro de las 2 horas siguientes al cierre guarda lo que acaba de cerrar, con las mismas lecturas y las mismas
  funciones que muestran el período en vivo. Así el período en vivo y el cerrado no pueden diferir.
- **Una sola vez.** Si el archivo ya existe, no se reescribe.
- **Una fuente que no responde** se reintenta hasta 100 minutos después del cierre. Después se guarda igual, con esa
  cifra como «—» («sin datos»), nunca como cero.
- **Un cierre perdido queda perdido.** Si la consola estuvo detenida las 2 horas, ese período no se guarda: calcularlo
  después mediría días equivocados.
- **SAP llega con un día de atraso** (la copia corre cada mañana). El mes guardado puede no incluir la venta de su
  último día; la tarjeta lo indica con «hasta el dd-mm».

## Decisión 3 — Archivos en el servidor, con respaldo

`~/r4-console/summaries/semana/<id>.json` y `…/mes/<id>.json`.

- Es la misma forma en que la consola ya guarda los registros de sus trabajos. El despliegue no toca esa carpeta.
- Pesan poco (unos 60 archivos al año) y no se borran.
- **Respaldo nocturno** junto con los archivos de estado de la consola, con la retención de los demás respaldos (30
  días, siempre los 3 más nuevos). Los archivos con secretos de esa carpeta quedan fuera del respaldo.

## Decisión 4 — La mesa de ventas entrega los resultados del período

La lectura `GET /api/console/crm?days=N` agrega:

- ganadas (por vendedores y por el agente) y perdidas en la ventana, con los motivos de pérdida;
- por vendedor: cuántas tomó, cuántas vencieron y cuántas ganó.

Se cuentan por los eventos de cierre de cada caso. Los descartados como «no era oportunidad» y los contactos de prueba
quedan fuera. Sigue siendo la única lectura de la consola fuera de R4 (ADR-062 D9), la misma ruta y solo lectura.

## Decisión 5 — Dónde se ve

En «Resumen ejecutivo», junto a las pestañas en vivo («7 días · 30 días · Este mes»):

- **«Semana cerrada»** y **«Mes cerrado»**, con un selector de los períodos guardados y la línea «Guardado el dd/mm
  hh:mm: no cambia».
- Cada período se compara con el anterior guardado.
- Un dato «sin datos» se muestra como «—».

## Evaluación (va con la implementación)

- **Bordes del período:** lunes y día 1 en hora de Chile, en verano y en invierno, minutos antes y después de la
  medianoche, cambio de año y un lunes que también es día 1.
- **Una sola vez:** guardar dos veces el mismo período deja un solo archivo, sin cambios.
- **Fuente caída:** se reintenta hasta el minuto 100 y después se guarda «—», nunca cero.
- **Mesa:** los resultados del período contra filas sintéticas.

R4 Core no cambia: ninguna tabla, ninguna ruta, ningún concepto nuevo.

## Fuera de alcance

- El resumen diario (decisión del owner: lo cubre «Hoy»).
- Texto escrito por un modelo, avisos al teléfono y correos (decisión del owner, 2026-12-09).
- Bloques que dependen de otro trabajo: temas con más preguntas sin resolver, productos más pedidos sin stock y venta
  neta por vendedor contra su meta.

## Consecuencias

- Se cierran los entregables de resúmenes semanal y mensual; el diario queda cubierto por «Hoy».
- La consola gana una revisión periódica más y una carpeta de archivos con respaldo. Sigue sin base de datos.
- La lectura de la mesa crece con un bloque de resultados; la regla de «una sola lectura fuera de R4» no cambia.
