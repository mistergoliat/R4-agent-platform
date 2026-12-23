# ADR-072 — Resúmenes e informes periódicos: en la consola y por correo

- **Identificador:** `R4-CONSOLE-SUMMARIES-01`
- **Estado:** **Propuesto, revisado 2026-12-11.**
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
  - Resuelto por el owner el 2026-12-11, que reemplaza parte de lo del 2026-12-09 («dale, pero los correos pueden llegar
    los miércoles? con eso acepto tus decisiones»):
    - **Informes por correo**: semanal, mensual y trimestral. Ninguno más largo.
    - Todos llegan **los miércoles a las 08:00, hora de Chile**, en correos separados la misma mañana:
      - el semanal cada miércoles;
      - el mensual el primer miércoles después de cerrar el mes;
      - el trimestral el primer miércoles después de cerrar el trimestre.
    - Detalle y comparación:
      - el semanal, por día, contra la semana anterior;
      - el mensual, por semana (lunes a domingo, recortadas al mes), comparando sus semanas y contra el mes anterior;
      - el trimestral, por mes, contra el trimestre anterior.
    - Seis bloques: lo más importante, ventas, fallos, rendimiento y uso, qué cambió y propuestas de mejora.
    - **Vuelve el texto escrito por un modelo**, solo para «lo más importante» y «propuestas». Lleva un validador de
      cifras y, si no pasa, el texto por reglas.
    - Destinatarios: solo el owner, por una lista que la consola puede ampliar.
    - Se mantiene: cada período guardado no cambia y no hay avisos al teléfono.
  - Los despliegues necesitan el OK del owner por SHA.
- **Fecha:** 2026-11-30, revisado 2026-12-09 y 2026-12-11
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

## Revisión 2026-12-11 — Informes por correo

Las decisiones 1 a 5 siguen vigentes. Las siguientes las amplían.

### Decisión 6 — También se guarda cada día

Cada medianoche de Chile se guarda el día que cerró. Es el mismo archivo, la misma regla de una sola vez y las mismas
lecturas, con una ventana de 1 día.

- Es solo almacenamiento: no tiene pestaña propia.
- Sirve para el detalle por día del informe semanal y para sumar las semanas del mensual.
- Un día que no se guardó aparece en el informe como «sin datos» y se nombra en «Datos que faltaron».

### Decisión 7 — Cuándo se arma y cuándo sale

La misma revisión de cada 5 minutos, los miércoles entre las 08:00 y las 12:00 de Chile:

- **Semanal**, siempre: la semana de lunes a domingo que terminó el domingo anterior.
- **Mensual**, si el miércoles cae entre el 1 y el 7: el mes anterior.
- **Trimestral**, si además el mes es enero, abril, julio u octubre: el trimestre anterior.

Las 08:00 dejan pasar la copia diaria de SAP de la madrugada, así la venta del domingo y la del último día del mes ya
están.

Cada informe **se guarda una sola vez** como un archivo más (`informe-semana`, `informe-mes`, `informe-trimestre`) y
no cambia después.

- Una fuente que no responde se reintenta hasta las 11:00. Después se guarda igual, con esa fuente nombrada en «Datos
  que faltaron».
- **El envío es aparte y también ocurre una sola vez.** Una marca en archivo, escrita tras el primer envío correcto,
  impide un segundo envío. Si falla, se reintenta en la siguiente revisión dentro de la ventana.

### Decisión 8 — Qué lleva cada informe

Cada informe se arma con lo que se guardó al cerrar cada día, semana o mes, y con estas lecturas hechas el miércoles:

- la venta neta de SAP por día y por mes, desde la lectura de la mesa de ventas;
- los avisos «el agente se equivocó»;
- el conocimiento firmado;
- los cambios aplicados al grafo de productos;
- las versiones del agente en producción;
- las novedades de la mesa de ventas.

Las semanas del mensual van de lunes a domingo, recortadas al mes. Una semana corta se muestra pero no compite por
«la mejor» o «la peor». El trimestral suma los tres informes mensuales guardados. Las medianas y los porcentajes no se
suman: en el trimestre quedan como «—».

| Bloque | Contenido |
|---|---|
| Lo más importante | Hasta 5 frases. La venta siempre primero. Luego los cambios más grandes contra el período anterior, la mejor y la peor parte, y los datos que faltaron. |
| Ventas | El detalle (día a día, semana a semana o mes a mes) con barra de venta, cambio, conversaciones, fallos y personas en la app. Luego venta neta, venta del agente en la web, cotizaciones, ganadas y perdidas contra el período anterior, y los motivos de pérdida. |
| Fallos | Clientes más de 4 minutos sin respuesta, consultas que esperaron a una persona, respuestas que fallaron, mensajes no entregados, respuestas lentas, calificaciones «Mal», avisos «el agente se equivocó» y próximas acciones vencidas. |
| Rendimiento y uso | Conversaciones, resueltas sin persona, tiempo de respuesta, costo del modelo, uso de la app de ventas, conversaciones por canal y, por persona, días en la app, casos tomados, vencidos y ganados. |
| Qué cambió | Novedades de la mesa, versiones nuevas del agente por canal, conocimiento firmado y cambios del grafo (cuántos automáticos). |
| Propuestas | Hasta 3, cada una con su evidencia y «qué haría falta». Nada se aplica solo. |

Una cifra sin fuente se muestra como «—» o «sin datos», nunca como cero.

El correo usa tablas y barras en HTML, sin imágenes ni scripts. Se lee en el ancho de un cliente de correo de escritorio
y en un teléfono.

### Decisión 9 — Texto del modelo, con validador y texto por reglas

«Lo más importante» y «Propuestas» siempre tienen un **texto por reglas**: los cambios más grandes sobre umbrales fijos
y propuestas tomadas de las cifras.

Con su propio interruptor, un modelo puede reescribir esos dos bloques:

- **Recibe solo agregados:** las cifras del período y del anterior, el detalle por parte, los motivos de pérdida, los
  canales, cuántas personas tienen casos (sin nombres) y qué cambió. Nunca datos de clientes.
- **Responde un JSON fijo**, con un largo máximo por frase.
- **Validador de cifras.** Cada número que escribe debe ser una cifra del informe, una diferencia o un porcentaje de
  cambio calculado con ellas, o una fecha del período, a su precisión mostrada. El validador entiende el formato
  chileno (punto de miles, coma decimal, millones).
- **Si una sola cifra no calza**, o la respuesta no es válida, o el modelo no responde, el informe usa el texto por
  reglas.
- **El correo dice quién escribió el texto.**
- Es una llamada por informe, al armarlo el miércoles. La vista previa y la prueba nunca llaman al modelo.

### Decisión 10 — Envío

El envío usa el mismo relé SMTP de Brevo que ya usa la mesa de ventas para sus avisos por correo, con el mismo código y
sin dependencias nuevas. La credencial vive solo en el entorno de la consola.

Interruptores, todos apagados por defecto:

- qué informes se envían, con una lista vacía, «solo prueba» o los tres;
- la lista de destinatarios (al principio, solo el owner);
- el modelo y su credencial, sin modelo por defecto.

La pantalla «Informes por correo» muestra:

- cada informe tal como llega;
- los informes guardados;
- si el envío está encendido y a quién va, con el correo enmascarado;
- el botón «Enviarme una prueba», solo para el owner. La prueba lleva «Prueba ·» en el asunto y no cuenta como envío.

### Fases

- **F1 — semanal:** guardado diario, el informe semanal con texto por reglas, la pantalla con vista previa y la prueba
  del owner, y su envío automático.
- **F2 — mensual y trimestral:** sus informes y su envío automático, cada uno en el mismo interruptor de envío.
- **F3 — texto del modelo:** con su propio interruptor, el validador y el texto por reglas de respaldo.

Las tres se construyen juntas. Se encienden en orden y cada una con el OK del owner.

### Evaluación de la revisión

- **Calendario:**
  - miércoles antes de las 08:00, entre 08:00 y 12:00, y desde las 12:00;
  - el primer miércoles del mes con y sin trimestre;
  - un martes;
  - el cambio de año.
- **Semanas de un mes:** recortadas al mes, incluido un mes que empieza en lunes.
- **Sin datos:** una fuente caída o un día sin guardar dan «—» o «sin datos», nunca cero.
- **Validador:**
  - acepta una respuesta con cifras del informe;
  - rechaza una cifra inventada, una hora inventada, un JSON inválido y una respuesta demasiado corta;
  - todo con un modelo falso.
- **Una sola vez:**
  - el segundo envío del mismo informe no sale;
  - un envío fallido se reintenta;
  - la prueba no deja marca.
- **Correo:**
  - los seis bloques en orden;
  - texto escapado;
  - sin imágenes ni scripts;
  - revisado en el ancho de escritorio y de teléfono.

R4 Core sigue sin cambios.

## Fuera de alcance

- El resumen diario como pantalla (decisión del owner: lo cubre «Hoy»). El día se guarda solo como insumo del semanal.
- Avisos al teléfono (decisión del owner, 2026-12-09).
- Informes más largos que el trimestral (decisión del owner, 2026-12-11).
- Destinatarios fuera del owner hasta que él los agregue.
- Bloques que dependen de otro trabajo: temas con más preguntas sin resolver, productos más pedidos sin stock y venta
  neta por vendedor contra su meta.

## Consecuencias

- Se cierran los entregables de resúmenes semanal y mensual y de informes periódicos; el diario queda cubierto por «Hoy».
- La consola envía correos por primera vez, con un solo destinatario al principio y todo apagado por defecto.
- La consola gana una revisión periódica más y una carpeta de archivos con respaldo. Sigue sin base de datos.
- La lectura de la mesa crece con un bloque de resultados; la regla de «una sola lectura fuera de R4» no cambia.
