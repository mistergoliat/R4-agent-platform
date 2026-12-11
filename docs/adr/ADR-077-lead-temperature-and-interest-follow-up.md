# ADR-077 — Temperatura del contacto y seguimiento cuando hubo interés sin cotización

- **Identificador:** `R4-SALES-LEAD-TEMPERATURE-01`
- **Estado:** **Propuesto**, con tres fases autorizadas por el owner: T1, medir («dale con medir», 2026-12-02); T3,
  el seguimiento en sombra («dale con la fase T3», 2026-12-02); y T2, mostrar («autorizo t2», 2026-12-03). T4 necesita
  su autorización explícita. El owner pidió construir T4 el 2026-12-10: **T4 está construido, apagado**
  (`R4_PROD_INTEREST_FOLLOWUP_MODE`, apagado por defecto). Encenderlo es otra decisión del owner.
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
  - ADR-062, la mesa: muestra la temperatura de cada oportunidad, calculada desde las señales del registro.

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

## Decisión 2 — La regla se aplica donde está cada dato; Core no cambia

- **El paquete de ventas** calcula la temperatura para su seguimiento, desde las señales registradas. No conoce la
  intención de la conversación: por regla del paquete (ADR-062), nunca decide por esa etiqueta.
- **La mesa** calcula la temperatura que muestra, con la misma regla, sobre las señales que ya recibe en cada
  registro. Es la única que aplica la fila «sin temperatura» por intención, porque la intención es suya. El registro
  no lleva un campo nuevo.
- **Modificada el 2026-12-03, al construir T2.** Antes decía que el paquete enviaba la temperatura y la mesa la
  guardaba sin recalcular. Cambió por dos razones:
  - el paquete no puede aplicar la regla completa, porque no usa la intención;
  - un campo nuevo en un registro de formato estricto obligaba a desplegar la mesa y el paquete en un orden fijo.
    Con el orden equivocado, la mesa rechazaba todos los registros.
- **El costo:** la regla está escrita dos veces. Las dos copias se prueban con la misma tabla de casos.
- **R4 Core no conoce la temperatura.** Es un concepto de ventas, como cotización u oportunidad.
- **La mesa** la muestra en la oportunidad y la usa para ordenar: primero «en riesgo», después calientes, tibias y
  dormidas.

## Decisión 3 — Seguimiento sin cotización: un mensaje, una vez, escrito por el agente

Una segunda fuente del paquete de ventas para el propósito de seguimiento (ADR-055, Decisión 4).

- **Candidatos:** conversaciones tibias o frías, sin cotización, con la tarea en espera del cliente.
- **Cuándo:** la misma ventana del primer paso de ADR-055, entre las 18 h y las 23 h 30 desde el último mensaje del
  cliente, dentro del horario.
- **Cuántos:** uno. No hay segundo mensaje sin cotización.
- **Canales:** todo canal con una ventana de respuesta abierta: WhatsApp, Instagram y Facebook. El chat web queda
  fuera: no hay cómo escribirle al visitante que se fue.
- **Pasa por la misma compuerta de contacto:** tope de frecuencia, separación mínima, baja voluntaria, horario y
  apagado de emergencia. Nada de eso cambia.
- **Nunca sale si:**
  - la conversación tiene cotización: manda la secuencia de ADR-055;
  - una persona tomó la conversación o es dueña de la oportunidad: el seguimiento es de esa persona;
  - el contacto no tiene temperatura.

### El mensaje lo escribe el agente, no es un texto fijo

Decisión del owner, 2026-12-02: «que no sean mensajes quemados»; «que el mismo agente haga la pregunta».

- **Cómo:** cuando la compuerta aprueba el contacto, la plataforma abre un turno del agente con un marco fijo, como
  ya hace con la baja voluntaria. El marco dice la temperatura, el producto de la observación registrada y qué se le
  pide: una sola pregunta, corta, en el tono de la conversación.
- **Lo que el marco prohíbe:** precios, promesas de stock, descuentos y más de un mensaje. Un tibio recibe la oferta
  de cotizar; un frío, solo la puerta abierta.
- **La salida del modelo no es confiable.** Antes de enviar, la plataforma revisa el mensaje con reglas fijas: un
  solo mensaje, largo máximo, sin montos ni cifras de precio. Si no pasa, o el modelo falla, sale el texto de
  referencia de abajo.
- **Los dos textos de referencia,** aprobados por el owner el 2026-12-02. Van en el marco como ejemplo y son el
  respaldo cuando la revisión falla:
  - Tibio: «Hola, ¿seguiste viendo {producto}? Si quieres, te preparo la cotización con el despacho a tu comuna y te
    la dejo lista.»
  - Frío: «Hola, ¿te quedó alguna duda sobre {producto}? Lo que necesites saber, me escribes por aquí.»
  - Con varios productos vistos, en lugar del nombre va «lo que estuvimos viendo».
- **La línea de baja** la agrega la plataforma, igual que hoy. No depende del agente.
- **Costo:** cada seguimiento es una llamada al modelo. Cuenta para el tope de gasto del canal.

### Solo dentro de la ventana abierta

- El mensaje libre del agente sale únicamente con la ventana de respuesta abierta (24 h desde el último mensaje del
  cliente).
- **Fuera de la ventana** solo puede salir lo que cada canal permite: en WhatsApp, una plantilla aprobada por el
  proveedor, que es texto fijo por definición. Esta decisión no envía nada fuera de la ventana.
- Un mensaje posterior para quien no tuvo cotización necesitaría su propia plantilla y otra decisión.

## Decisión 4 — Primero se mide, después se escribe

- La regla se corre en sombra sobre conversaciones ya registradas, sin enviar nada.
- El informe dice cuántas conversaciones caen en cada nivel y cuántas de cada nivel llegaron a cotización y a venta.
- Las reglas de la Decisión 1 se ajustan con ese informe antes de encender ningún mensaje.

## Fases

| Fase | Qué | Dónde |
|---|---|---|
| T1 | Un informe de solo lectura: la regla aplicada a las señales que la mesa ya guarda de cada conversación. No se envía ni se muestra nada | Mesa |
| T2 | Etiqueta y orden en la mesa; en la consola, conversión por temperatura y el registro de cada decisión de contacto. Las dos señales nuevas, solo si los primeros números reales las piden | Mesa, consola y la API de R4 |
| T3 | La segunda fuente de seguimiento, en sombra: decide, hace escribir al agente y registra el mensaje que habría salido. No envía | Paquete de ventas |
| T4 | Seguimiento sin cotización activo (construido, apagado: 2026-12-10) | Paquete de ventas y la compuerta de contacto |

T1 no depende de nada nuevo. Los textos de referencia que T3 necesita quedaron aprobados el 2026-12-02.

**Resultado de T1 al 2026-12-02.**
- La mesa ya guarda, por conversación, la intención y cuatro de las señales. La regla se puede medir sobre eso sin
  tocar el paquete de ventas: el informe es una consulta de solo lectura que se corre a mano.
- Mientras solo se mide, «tibio» es un producto visto más una propuesta. Las dos señales nuevas pasan a T2: se
  construyen si los primeros números reales muestran que hacen falta para separar tibio de frío.
- **Todavía no hay con qué ajustar la regla.** Los canales siguen en piloto y casi todas las conversaciones son de
  prueba. El informe corre y clasifica, pero su resultado no dice nada sobre clientes.
- La medición empieza sola cuando un canal se abra a clientes: no hay que construir nada más para eso.

**Resultado de T3 al 2026-12-02** (construido, sin desplegar).
- **En producción, solo registrar.** La compuerta de contacto acepta fuentes que nunca envían, cualquiera sea su modo.
  La fuente nueva decide una vez por conversación, en la ventana de las 18 a las 23 h 30, y deja registrado el texto de
  referencia. Corre en el proceso de cada canal (owner, 2026-12-03: «hay que cubrir todos los canales»), con o sin el
  seguimiento de cotizaciones encendido. En el chat web solo cuenta cuántos habría: no hay cómo escribirle al
  visitante.
- **La temperatura usa solo las señales registradas.** R4 no guarda la intención de la conversación: vive en la mesa.
  Mientras solo se registra, una conversación de postventa que vio un producto cuenta como fría. Hay que resolverlo
  antes de enviar.
- **Un contacto caliente sin cotización** (despacho cotizado y producto visto) también recibe seguimiento, con el
  texto del tibio. La Decisión 3 hablaba solo de tibios y fríos.
- **El mensaje del agente, fuera de producción.** Dos casos del banco de pruebas le dan al agente el marco del
  seguimiento. Corridos con un modelo real, sin entregar nada, el agente escribió un mensaje corto por caso, sin
  precios, y los dos pasaron la revisión fija. Los dos quedaron casi iguales al ejemplo del marco.
  - La muestra usó el modelo de desarrollo, no el de producción, y la definición de evaluación del agente.
  - Para que el agente escriba con sus palabras, el marco no debería llevar el ejemplo completo. Es una decisión
    para T4.
- **Lo que falta para T4:** retener el mensaje del agente antes de la entrega, revisarlo y reemplazarlo por el texto
  de referencia cuando no pasa. Hoy la respuesta de un turno sale directo al contacto.

**Resultado de T2 al 2026-12-03.** La mesa y la consola están en producción desde ese día. La lectura de la API de
R4 está fusionada y sale con el próximo despliegue de R4; hasta entonces la pantalla de la consola dice «todavía no».
- **La mesa** muestra la temperatura en cada oportunidad abierta y ordena «para contactar hoy»: primero las que
  están en riesgo, después las dormidas de caliente a fría. La calcula desde las señales guardadas, así que cubre
  también los registros anteriores. No hubo migración ni cambio en el registro.
- **La consola** tiene la pantalla «Contacto con clientes»: cada decisión de la compuerta (enviado, solo registrado,
  frenado), por canal y tipo de mensaje, lo que frenó cada regla y los seguimientos por interés según la temperatura
  que la mesa da a esa conversación. Los que la mesa tiene como postventa o servicio se muestran aparte. En
  «Oportunidades» está la conversión por temperatura.
- **La API de R4** tiene una lectura nueva de las decisiones de contacto, para el lector de servicio o un operador.
  Es genérica: no devuelve la clave ni la dirección del contacto, y la referencia de la fuente es opaca para Core.
- **Las dos señales nuevas no se construyeron.** Siguen esperando números reales que muestren que hacen falta.
- **Sigue abierto para T4:** cómo se deja fuera del envío una conversación de postventa. La mesa ya la distingue al
  mostrar; el paquete, que es quien enviaría, todavía no.

**Resultado de T4 al 2026-12-10** (construido, apagado; sin desplegar).
- **El interruptor:** `R4_PROD_INTEREST_FOLLOWUP_MODE=active`. Sin él, todo queda exactamente como en T3: solo se
  registra. Además necesita `R4_PROD_CONTACT_MODE`: el apagado de emergencia de la compuerta (`off`) también devuelve
  este seguimiento a T3. Con la compuerta en `observe`, registra lo que T4 haría, sin despertar al agente.
- **Canales:** WhatsApp, Instagram y Facebook. En Instagram y Facebook, encenderlo también enciende las palabras de baja,
  porque el mensaje le dice al cliente que puede responder BAJA. El chat web sigue fuera: solo cuenta.
- **Retener y revisar.** Cuando la compuerta deja salir el contacto, la plataforma abre un turno del agente con el
  marco. La respuesta de ese turno no sale directo: queda retenida. En el barrido siguiente se revisa con las reglas
  fijas y sale con la línea de baja, que agrega la plataforma. Si no pasa, sale el texto de referencia. También sale el
  texto de referencia si el agente escribió dos mensajes o ninguno, si el modelo falló, o si el turno tarda más de
  10 minutos. Todo dentro de la misma ventana: pasadas las 23 h 30 no sale nada.
- **Con el modelo caído** no sale el aviso de falla técnica. Sale el texto de referencia y la conversación queda con
  una persona, como cualquier falla del modelo.
- **No sale nada, y queda el motivo,** si el cliente escribió antes de resolverse el turno, si una persona tomó la
  conversación o si pasó el plazo.
- **Una vez por conversación:** la decisión queda registrada y no se repite, tampoco al reiniciar.
- **Costo:** el turno es una corrida del agente de la conversación. Sus tokens suman donde suman los de cualquier otra
  corrida, también en el tope diario de gasto. Hoy ese tope existe solo para el chat web.
- **Postventa: se deja fuera por lo registrado, nunca por la etiqueta.** El paquete no lee la intención (ADR-062 O1).
  No sale si hubo una persona en el caso: una consulta al equipo, un traspaso o un mensaje desde la mesa. Tampoco si se
  leyó el historial de compras del cliente, se verificó su identidad o se inició o consultó una compra. Queda un
  riesgo: una duda de postventa que el agente resolvió solo, sin nada de eso y mirando un producto, cuenta como fría.
  El owner decide si acepta ese riesgo o si el paquete puede usar la etiqueta de la mesa solo para no enviar.
- **El marco sin el ejemplo** es una opción: `R4_PROD_INTEREST_FOLLOWUP_FRAME=own_words`. Por defecto el marco lleva
  el ejemplo, como en la muestra de T3. El owner elige después de ver muestras.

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
- **El mensaje del agente:**
  - con un precio, un monto o una promesa de stock en la salida: no se envía y sale el texto de referencia;
  - con dos mensajes o sobre el largo máximo: lo mismo;
  - con el modelo caído: sale el texto de referencia, dentro de la misma ventana;
  - la línea de baja está siempre, escriba lo que escriba el agente;
  - con la ventana cerrada: no sale nada.
- **Repetibilidad:** las mismas observaciones dan la misma temperatura.
- **En sombra, antes de T4:** el informe de T1 y una muestra de los mensajes de T3, revisada a mano por el owner.

## Decisiones del owner

1. ~~Las reglas de cada nivel (Decisión 1).~~ Resuelta el 2026-12-02: «están bien». Se ajustan con los primeros
   números reales.
2. ~~Los textos del mensaje tibio y del frío.~~ Resuelta el 2026-12-02: aprobados como referencia; el mensaje lo
   escribe el agente (Decisión 3).
3. ~~Canales.~~ Resuelta el 2026-12-02: todo canal con ventana abierta, también Instagram y Facebook.
4. **Abierta:** si el primer seguimiento con cotización (ADR-055), hoy texto fijo, pasa también a escribirlo el
   agente. Recomendación: decidirlo después de ver la muestra de T3.

## Pendiente, con su propio diseño

- **El seguimiento del chat web va por correo** (owner, 2026-12-02). Falta decidir cómo se obtiene el correo del
  visitante y cómo se envía. Este ADR no lo resuelve.

## Fuera de alcance

- Campañas a quienes compraron antes: es del motor de oportunidades, no de este seguimiento.
- Un puntaje calculado por un modelo.
- Usar el historial de compras para la temperatura.
