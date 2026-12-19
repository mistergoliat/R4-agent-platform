# ADR-083 — Lo que el cliente ya compró (tienda + SAP), el complemento compatible y las campañas

- **Identificador:** `R4-CUSTOMER-OPPORTUNITIES-01`
- **Estado:** **Propuesto.** El owner autorizó el 2026-12-08 dejar funcionando el Perfil de cliente y el motor de
  oportunidades, y dejar la lectura de Pesín lista **sin activar**. Activar una versión de Pesín, enviar una campaña y
  construir las pantallas necesitan su OK explícito, cada uno por separado. El 2026-12-10 el owner pidió redactar el
  cambio para el chat web (D12) y dibujarlo en el lienzo; construirlo necesita otra autorización.
- **Fecha:** 2026-12-08; D12, 2026-12-10.
- **Mandato:**
  - Owner, 2026-12-08: «eso era lo que hacía el perfil de cliente, usaba las ventas de tienda. Quizás ahora deberíamos
    completar ese microservicio y alimentarlo con SAP + web».
  - Owner, 2026-12-08, sobre el motor de oportunidades: «si el cliente tiene una barra, nosotros ofrecerle justo el
    disco compatible, no otra barra».
  - Owner, 2026-12-08: «cuando existan oportunidades que sean similares, que sean una especie de campaña. Así podemos
    enviar los mensajes, mails o lo que sea a los clientes específicos y podemos ver su rendimiento, retorno, costo».
  - Owner, 2026-12-08, segunda vuelta: «ver cómo integraríamos todas las acciones que hemos realizado al cliente, desde
    la generación de la oportunidad, hasta todas las compras que ha realizado con nosotros para recién ahí integrarlas al
    motor de oportunidades»; «quita mi criterio comercial por ahora, como una otra prueba para ver si mejoran las
    oportunidades»; «propón alguna vista […] para que se pueda ver el detalle del cliente, así como un CRM formal».
  - Owner, 2026-12-10, sobre el chat web: «queremos potenciar la web. Si la persona inició sesión, con el
    consentimiento aceptado y la sesión iniciada podemos reconocer que el cliente está haciendo tal cosa»; «si el
    cliente no inició sesión y da su correo que hace match con la orden que quiere ver + la validación de identidad,
    podemos confirmar que efectivamente es él».
- **Autoridad superior:**
  - Constitución: la salida del modelo no es confiable; las escrituras requieren ejecución gobernada; el Core no
    contiene conceptos de un dominio.
  - Reglas del repositorio: R4 no lee tablas internas de otro sistema; cada dato tiene un dueño.
  - ADR-058: el grafo de la tienda, firmado por el owner, es la única fuente de «qué producto va con cuál».
- **Modifica:**
  - La integración con el Perfil de cliente (R4-J4): agrega una lectura nueva. La lectura anterior, con datos de
    ejemplo y verificación por código, queda como está.
  - El perfil de Ventas de WhatsApp: una versión nueva que puede usar la lectura. No se activa con esta decisión.
- **No modifica:**
  - Las versiones de Pesín que atienden hoy, en WhatsApp y en el chat web.
  - ADR-065 (claves de contacto en la mesa, propuesto): sigue siendo la decisión sobre qué ve el vendedor. Esta
    decisión define quién calcula el cruce y con qué reglas.
  - La política de descuentos: no hay descuentos.

## Contexto

Tres piezas existían por separado y ninguna estaba terminada:

1. **El Perfil de cliente** conocía al cliente solo por su cuenta de la tienda web. Una persona que compra por la web y
   también por un vendedor, o que tiene dos cuentas, aparecía como varios clientes distintos. Las ventas que no pasan
   por la web no existían para el Perfil. Además, el servicio instalado no pedía credencial.
2. **El motor de oportunidades** proponía productos por «otros clientes que compraron esto también compraron aquello».
   Esa regla puede proponer otra barra a quien ya tiene una barra, y nunca verificaba que los productos fueran
   compatibles.
3. **Pesín** no sabe qué tiene el cliente. A un cliente antiguo le recomienda igual que a uno nuevo.

Lo que cambió y hace posible cerrarlas:

- Existe una copia diaria de las ventas de SAP con el RUT del cliente y el código de cada producto. Ese código es el
  mismo que usa la tienda, así que una venta de SAP se puede leer como «este cliente tiene este producto de la tienda».
- El grafo de la tienda (ADR-058) ya dice, firmado por el owner, qué discos sirven para cada barra, qué collarines,
  qué banco entra en qué rack. Varias de esas relaciones tienen además una verificación de medidas.

## Decisiones

### D1. El Perfil de cliente es el dueño de «quién es el cliente y qué compró»

- El Perfil de cliente lee dos fuentes, las dos en solo lectura: la tienda web y la copia de ventas de SAP.
- R4, la mesa de ventas, la consola y el motor de oportunidades le preguntan al Perfil. Ninguno lee esas fuentes por
  su cuenta ni repite las reglas del cruce.
- La tienda manda para los pedidos web. Las ventas de SAP que corresponden a la tienda web o a un marketplace no se
  cuentan desde SAP: ya están como pedidos de la tienda, y contarlas dos veces duplicaría lo que el cliente tiene.
- Las notas de crédito y las devoluciones restan. Un producto devuelto no es un producto que el cliente tiene.

### D2. Un cliente son sus cuentas de tienda y sus códigos de SAP, unidos por RUT, correo o teléfono

- **Claves:** de una cuenta de la tienda, su correo, los RUT de sus direcciones (personal y de facturación) y los
  teléfonos de sus direcciones. De un cliente de SAP, el RUT que viene en su código.
- **Antes de comparar, se normaliza:** RUT con dígito verificador correcto; teléfono chileno en un solo formato;
  correo en minúsculas. Lo que no pasa la normalización no es una clave.
- **Una clave compartida por muchas cuentas no une a nadie.** Un teléfono de central o un RUT de relleno aparecen en
  muchas cuentas; con más de tres cuentas la clave se ignora para unir.
- **Las claves genéricas nunca unen.** El cliente genérico de SAP («venta sin identificar») no es un cliente.
- **Si hay duda, no hay historial.** Una clave que no lleva a un solo cliente se responde como ambigua, y quien
  preguntó no recibe compras. Un grupo de cuentas demasiado grande para ser una persona se trata igual.
- **La referencia del cliente es un dato personal.** No se escribe en registros y nunca se le entrega a un modelo.

### D3. Toda lectura del Perfil pide credencial, y cada uso tiene su propio permiso

- Cada consumidor tiene su credencial y solo los permisos que usa.
- Son permisos separados: saber a qué cliente pertenece una clave; ver la ficha con nombre y claves; ver las compras
  con montos; y «qué productos tiene el dueño de este teléfono», que es el único que usa Pesín.
- Sin credencial válida no hay respuesta. El servicio no arranca estas lecturas si la exigencia de credencial está
  apagada.

### D4. El motor de oportunidades propone el complemento compatible, nunca otro igual

- **Fuente de compatibilidad:** las relaciones de complemento del grafo firmado (discos para una barra, collarines,
  barra que apoya en un rack, banco dentro de un rack, accesorios, «se usa junto con»). Las relaciones de reemplazo y
  de versión no son oportunidades.
- **Solo relaciones revisadas.** Lo que el grafo marca como pendiente de revisión queda fuera.
- **Nunca otro del mismo tipo.** Si el cliente ya tiene un producto de ese tipo, no se le propone otro.
- **Con uno basta.** En las relaciones cuyo otro extremo es una barra o un rack (la barra de un disco, de un rack o de
  un collarín; el rack de una barra), si el cliente ya tiene uno de los productos que el grafo relaciona, esa relación
  no propone nada: quien tiene discos y una barra no recibe otra barra, aunque el grafo la clasifique como otro tipo
  (una barra de técnica) o no la clasifique. Más discos para su barra sí se pueden proponer.
- **Solo productos que se pueden vender hoy:** activos y con stock según el Catálogo.
- **«Otros clientes también compraron» solo ordena.** Entre dos complementos compatibles, va primero el que más se
  compra junto con lo que el cliente tiene. Por sí sola, esa señal no crea una oportunidad.
- **Corre cada noche**, sobre un archivo de compras que entrega el Perfil de cliente y la versión vigente del grafo.
  Cada corrida queda guardada con su fecha y con la versión de las reglas que usó.
- **No contacta a nadie.** Toda oportunidad nace con «contacto no autorizado».

### D5. Las oportunidades con la misma razón forman una campaña

- **Qué es una campaña:** los clientes que comparten una razón, por ejemplo «tienen barra olímpica y les faltan
  discos». Tiene sus clientes, los productos a ofrecer, cuántos se pueden contactar por cada canal y un valor potencial
  estimado.
- **Se mide contra un grupo de control.** Uno de cada diez clientes de cada campaña queda sin contactar, elegido de
  forma fija para que no cambie de una noche a otra. La diferencia entre lo que compran los contactados y lo que
  compra el grupo de control es el resultado de la campaña. Sin ese grupo no se puede saber si la venta fue por el
  mensaje.
- **Rendimiento, retorno y costo** se calculan por campaña: cuántos mensajes salieron, cuánto costaron, cuántos
  compraron y cuánto, contra el grupo de control.
- **El envío queda apagado.** Esta decisión no envía nada. Para encenderlo, cada campaña la aprueba el owner, y además:
  - por WhatsApp hace falta una plantilla aprobada por Meta;
  - por correo comercial hace falta el link de baja y el visto bueno legal;
  - no hay descuentos.

### D6. Pesín puede leer lo que el cliente tiene y lo que le sirve, solo en WhatsApp y solo para recomendar

- **Una capacidad nueva del pack de Ventas**, sin datos de entrada del modelo. La plataforma toma el teléfono de la
  conversación, que en WhatsApp viene verificado por Meta. El modelo no puede pedir el historial de otro número.
- **Qué recibe el modelo:** nombres de productos que el cliente tiene, con el mes de la compra, y sugerencias de
  complementos con su razón. Nunca la referencia del cliente, ni RUT, correo o teléfono, ni montos, ni nombres de
  personas.
- **Reglas de uso (van en la definición del agente):**
  - el historial se usa solo para recomendar un complemento: «para tu barra olímpica te sirven estos discos»;
  - Pesín no recita la lista de compras, ni siquiera si se la piden, y no menciona montos ni datos personales;
  - una sugerencia no es una oferta: antes de ofrecer, Pesín lee el producto en el Catálogo como cualquier otro
    (precio, stock);
  - si no hay historial, o el Perfil o el motor no responden, Pesín sigue atendiendo como siempre y no lo comenta.
- **En el chat web, solo con una identidad probada (D12).** Un visitante web no viene verificado como un número de
  WhatsApp. Sin una de las pruebas de D12, la lectura responde «sin historial», igual que hoy.
- **Riesgo aceptado, y por qué es acotado:** quien escribe desde el WhatsApp de un cliente puede enterarse de algún
  producto que ese cliente tiene, porque la recomendación lo nombra. No puede obtener la lista, montos, direcciones ni
  documentos. Ver las compras completas sigue detrás de la verificación por código (R4-J4), que esta decisión no cambia.

### D7. Las pantallas van primero al lienzo

Quedan propuestas, sin construir, y se construyen solo con la aprobación del owner:

- en la app de Ventas, la ficha del cliente con sus compras de tienda y de SAP, y las sugerencias del motor;
- en la consola, la pantalla «Campañas»: clientes, canal sugerido, grupo de control y resultado;
- en la consola, «Clientes», el registro formal: lista con búsqueda y filtros, y una ficha con el recorrido completo
  (D8). La consola es la vista completa y de administración; la app de Ventas muestra la parte comercial que el
  vendedor necesita.

### D8. El recorrido del cliente vive en el Perfil de cliente

- **Una sola línea de tiempo por cliente**, ordenada por fecha, con todo lo que pasó con él: sus compras de tienda y de
  SAP (D1), las oportunidades que generó el motor, los mensajes que se le enviaron y cómo terminaron (respondió,
  rechazó), sus casos de postventa y, cuando la mesa de ventas lo exponga, lo que gestionaron los vendedores.
- **Cada fuente sigue siendo de su dueño** y se lee en solo lectura. El Perfil las une con el mismo cliente unificado
  de D2. Un mensaje que no se puede atribuir a un solo cliente se cuenta, pero no se le asigna a nadie.
- **Permiso propio** («ver el recorrido»), separado de los de D3. El recorrido no se le entrega a un modelo: Pesín no lo
  recibe.
- **Al motor le llega lo mínimo:** en el archivo nocturno, por cada cliente, la fecha, el origen y el resultado de cada
  mensaje. Nunca el texto del mensaje.
- **Fuentes que faltan, a la vista:** la mesa de ventas todavía no expone sus oportunidades ni solicitudes por cliente;
  el recorrido lo dice («no conectada») en vez de mostrar un hueco.

### D9. El motor no pisa a quien ya se contactó

- **Silencio después de un mensaje.** Si al cliente se le escribió hace menos de 14 días, por cualquier origen (por
  ejemplo, un recordatorio de mantención), esa noche no entra a ninguna campaña.
- **Silencio después de un rechazo.** Si rechazó un mensaje hace menos de 180 días, tampoco.
- **Una campaña principal por cliente:** la de su mejor oportunidad. Un envío usa solo las principales, así nadie recibe
  más de un mensaje por corrida aunque esté en varias campañas.
- **El historial es parcial y se dice.** Solo se conocen los mensajes de las fuentes conectadas; la oportunidad queda
  provisional con «historial de contacto parcial».
- **Pendiente:** que una oportunidad abierta en la mesa (un vendedor ya la está trabajando) también detenga al motor,
  cuando la mesa exponga su lectura.

### D10. Cómo se mide una campaña, y cómo se prueba una regla antes de usarla

- **Resultado de una campaña** = lo que compran los contactados menos lo que compra el grupo de control (D5), en el
  mismo plazo, del producto sugerido o de su tipo. Con el costo del envío da el retorno.
- **Los envíos que ya existen** (recordatorios de mantención y mensajes de postventa) no tienen grupo de control. Se
  muestran con su respuesta y lo que el cliente compró después, sin atribuirles la venta. Para medirlos de verdad, cada
  envío nuevo debería dejar su grupo de control.
- **Prueba hacia atrás antes de cambiar una regla:** se elige una fecha pasada, cada variante sugiere con lo que el
  cliente tenía ese día, y las compras reales de los meses siguientes dicen cuál acertó más. Solo conteos agregados.

### D11. Prueba sin el criterio comercial: el grafo dice qué es compatible, la compra conjunta dice qué ofrecer

- **Qué se quita (política v3):** «solo relaciones revisadas», el orden fijo de áreas y la selección de áreas. Entran
  todas las relaciones de complemento del grafo firmado, también las que esperan revisión.
- **Qué decide en su lugar:** un candidato queda solo si se compró junto con algo que el cliente tiene en al menos dos
  pedidos distintos, y se ordena por esa frecuencia. Esto cambia dos puntos de D4 bajo v3: «solo relaciones revisadas»
  y «otros clientes también compraron solo ordena».
- **Qué se mantiene:** nunca reemplazo, versión ni modelo superior; nunca otro del mismo tipo; «con uno basta»; stock;
  y las reglas de contacto de D9.
- **Una relación sin revisar no llega a una conversación.** Sirve para armar campañas, que el owner revisa antes de
  cualquier envío, pero la lectura por cliente (la que usaría Pesín) devuelve solo relaciones revisadas.
- **El grafo se va puliendo solo:** cada versión firmada nueva (curador, ADR-058) entra en la corrida de la noche
  siguiente, sin cambiar código.
- **Es reversible:** la política se elige en cada corrida; volver a la anterior es un cambio de un parámetro.
- **Resultado de la prueba hacia atrás (D10), 2026-12-08, varias fechas de corte:** con v3 el motor encuentra algo
  que ofrecer a bastante más clientes y acierta alrededor del doble que con las reglas anteriores, tanto el producto
  exacto como su tipo. Sugerir solo por compra conjunta, sin grafo, acierta todavía más, pero no sabe si el producto
  calza; casi toda esa ventaja viene de clientes que compran otro peso del mismo tipo (más mancuernas, más discos), que
  la regla «nunca otro del mismo tipo» bloquea a propósito. Eso queda como campaña propuesta («completa tu set»), no
  como cambio de regla.
- **Estado:** v3 corre cada noche en modo sombra, sin contactar a nadie. Volver a las reglas anteriores es quitar un
  parámetro de la corrida.

### D12. Compras en el chat web: solo con una identidad probada, por tres caminos (enmienda a D6, 2026-12-10)

- **Qué cambia de D6:** las versiones web pueden recibir la capacidad. La plataforma la responde solo si la
  conversación tiene una identidad probada por uno de los tres caminos de abajo. Sin esa prueba responde «sin
  historial». Lo que recibe el modelo y las reglas de uso son las de D6.
- **Un correo escrito en el chat no prueba nada.** Cualquiera puede escribir el correo de otra persona. Sigue sirviendo
  para la cotización y para el aviso de respuesta (ADR-081), pero no para leer compras.

| Camino | Qué prueba | Qué se lee |
|---|---|---|
| **1. Sesión iniciada en la tienda** | La tienda firma, desde su servidor, que el visitante entró a su cuenta | Las compras de esa cuenta en la tienda |
| **2. Correo + código** | El visitante recibe un código en ese correo y lo escribe en una casilla del chat | Las compras de la tienda hechas con ese correo |
| **3. Correo + número de pedido** | El número y el correo, escritos en la conversación, coinciden con un pedido de la tienda | Solo los productos de ese pedido |

**Camino 1: sesión iniciada.**
- **La constancia la firma la tienda en su servidor, no en el navegador.** El módulo de la tienda le entrega al servidor
  del chat una constancia firmada con una clave de la tienda. Lleva la cuenta, la tienda, la hora y la sesión del chat a
  la que pertenece. Vence en 10 minutos y se renueva con cada página que el visitante abre.
- **R4 verifica la firma.** Nunca acepta una cuenta que venga del navegador o del modelo.
- **Si el visitante cierra sesión,** la constancia siguiente dice «sin sesión» y la lectura se corta desde ese momento.
- **Riesgo aceptado:** en un computador compartido con la sesión abierta, otra persona ve lo mismo que en la página «Mis
  pedidos» de la tienda.
- **Necesita una versión nueva del módulo de la tienda.** Sale después del lanzamiento del chat web.

**Camino 2: correo + código.**
- **Cuándo se ofrece:** Pesín ofrece verificar el correo solo cuando sirve, es decir, cuando el cliente habla de algo
  que ya tiene o pregunta qué le sirve. No lo pide de entrada.
- **La casilla la muestra la plataforma.** Pesín la pide con una marca. Pesín no envía el código ni lo ve.
- **La dirección sale de lo que el cliente escribió en la conversación**, con la misma regla que `quote.email` y la
  dirección de aviso. El modelo no puede proponer otra.
- **El correo con el código:**
  - La plataforma envía un código de 6 dígitos por el adaptador de correo de ADR-081, con el mismo remitente.
  - El correo dice solo el código, para qué sirve y «si no lo pediste, ignora este correo». No lleva link.
- **El código va directo a R4.** El cliente lo escribe en la casilla, que lo envía al servidor del chat y de ahí a R4.
  No es un mensaje de la conversación, no queda en el historial y nunca llega al modelo.
- **No revela si un correo es cliente:**
  - El código sale aunque ese correo no tenga compras, y la casilla siempre dice «te enviamos un código».
  - Que no hay compras se sabe recién después de verificar. Pesín sigue atendiendo como siempre y no lo comenta.
- **Topes:**
  - el código vence en 10 minutos y admite 5 intentos;
  - 3 códigos por conversación por hora;
  - 5 códigos por correo al día.

  Pasado un tope, la casilla dice «demasiados intentos, prueba más tarde» y Pesín sigue atendiendo sin historial.
- **Cuánto dura:** la verificación vale para esa conversación, hasta 24 horas. Después se vuelve a pedir.
- **Es una pieza genérica del Core de canales:** una «dirección de contacto verificada» en la conexión del canal, sin
  conceptos de Ventas.
  - No une contactos (ADR-053). Vale solo para esa conversación.
  - No cambia la verificación por código de R4-J4, que usa el servicio de identidad.

**Camino 3: correo + número de pedido.**
- **El cliente escribe el número del pedido y el correo con que compró.** Es lo mismo que pide la tienda para seguir un
  pedido sin iniciar sesión (ADR-061, nivel 2).
- **La plataforma toma los dos de lo que el cliente escribió.** El modelo no los copia (ADR-081 D1).
- **Si el correo del pedido coincide,** el modelo recibe los productos de ese pedido, con su mes. Nada de otros pedidos.
- **Un error no revela nada.** Un número que no existe y un correo que no coincide reciben la misma respuesta. Tope: 5
  intentos por conversación por hora.

**Qué se lee, en los tres caminos.**
- **Solo pedidos de la tienda** de esa cuenta, ese correo o ese pedido.
  - No se usa el cruce de D2 con SAP ni con otras cuentas. El visitante probó una cuenta o un correo, no un RUT.
  - Las compras hechas con un vendedor no aparecen en la web.
- **Responde el Perfil de cliente (D1),** con un permiso propio para cada camino (D3). R4 no lee la tienda para esto.
- **El modelo recibe lo mismo que en D6:** nombres de productos con su mes, y sugerencias con su razón. Nunca el
  correo, la cuenta, el número de pedido, montos ni datos personales.

**Lo que ve el cliente.**
- **Con sesión iniciada,** una línea de la plataforma en el chat: «Iniciaste sesión: Pesín puede ver lo que compraste
  en la tienda para recomendarte», con el botón «No usar». «No usar» corta la lectura para esa conversación.
- **Después de verificar,** una línea de la plataforma: «Correo verificado: an\*\*\*@ejemplo.cl» o «Pedido
  verificado».
- **Las pantallas** están en el lienzo «Consola R4», en la serie «Cliente · compras en el chat web».

**Consentimiento.** El texto de privacidad del chat web debe decir que, si el cliente inicia sesión o verifica su
correo, Pesín usa sus compras de la tienda para recomendar. Es un cambio al texto legal del lanzamiento, y lo revisa el
owner.

## Fases

| Fase | Qué | Estado |
|---|---|---|
| P1 | Perfil de cliente unificado: cruce, lecturas con credencial, archivo nocturno de compras | Autorizada |
| P2 | Motor: complemento por el grafo firmado, campañas con grupo de control, corrida nocturna | Autorizada |
| P3 | Capacidad de Pesín y versión nueva de WhatsApp, probada con el modelo real, **sin activar** | Autorizada |
| P4 | Pantallas de Ventas y de la consola, en el lienzo | Autorizada como propuesta |
| P5 | Activar la versión de Pesín que usa la lectura | **No autorizada** |
| P6 | Construir las pantallas | **No autorizada** |
| P7 | Enviar campañas y medirlas | **No autorizada** |
| P8 | Recorrido del cliente en el Perfil y contactos en el archivo nocturno (D8) | Autorizada |
| P9 | Reglas de contacto, campaña principal y política v3 en el motor, en modo sombra (D9, D11) | Autorizada como prueba |
| P10 | Pantallas «Clientes» y rendimiento de campañas, en el lienzo (D7) | Autorizada como propuesta |
| P11 | Que la mesa exponga lo que gestionan los vendedores, para el recorrido y para D9 | **No autorizada** |
| P12 | D12 redactada y sus pantallas en el lienzo | Autorizada (2026-12-10) |
| P13 | Caminos 2 y 3: Core de canales, lecturas del Perfil, servidor del chat y una versión web, **sin activar** | **No autorizada** |
| P14 | Camino 1: la constancia firmada en el módulo de la tienda, después del lanzamiento del chat web | **No autorizada** |
| P15 | Activar la versión web que lee compras, con el texto de privacidad actualizado | **No autorizada** |

## Evaluación (va con cada fase)

- **P1:** pruebas de las reglas del cruce (formatos de RUT y teléfono, clave compartida, clave genérica, cliente solo
  de SAP, ambiguo); pruebas de que cada lectura exige su permiso; conteos agregados del cruce sobre los datos reales,
  sin filas de clientes.
- **P2:** pruebas de que nunca se propone un producto del mismo tipo que uno que el cliente tiene, de que una relación
  sin revisar no genera oportunidades y de que el grupo de control no cambia entre corridas; una corrida real revisada
  por conteos.
- **P3:** pruebas de contrato con el Perfil y el motor simulados (encontrado, no encontrado, ambiguo, caído); prueba de
  que la respuesta al modelo no contiene referencia, claves ni montos; prueba de que en la web, sin una prueba de D12,
  la lectura no devuelve nada; examen con el modelo real, con casos de «qué le sirve a lo que tengo», de cliente sin historial y de
  cliente que pide su lista de compras.

- **P8:** pruebas de que cada fuente del recorrido exige su permiso, de que una fuente caída se informa como tal y no
  como «sin datos», y de que el archivo nocturno no lleva texto de mensajes.
- **P9:** pruebas de las ventanas de silencio, de una sola campaña principal por cliente y de que la lectura por
  cliente no devuelve relaciones sin revisar; la prueba hacia atrás de D10 comparando v3 con las reglas anteriores.
- **P13:**
  - pruebas de que un correo solo escrito no lee nada;
  - del código: vence, admite 5 intentos, respeta los topes por conversación y por correo, y da la misma respuesta con
    y sin compras;
  - de que el código nunca queda en el historial ni en el contexto del modelo;
  - de que un número de pedido con un correo que no coincide responde igual que un número que no existe;
  - de que el camino 3 trae solo ese pedido;
  - de que la verificación vence a las 24 horas;
  - un examen con el modelo real: cuándo ofrece verificar, cliente sin compras, y cliente que pide su lista.
- **P14:** pruebas de que se rechaza una constancia vencida, con firma falsa o de otra sesión del chat; de que cerrar
  sesión corta la lectura; y de que «No usar» la corta para esa conversación.

## Fuera de alcance

- Escribirle a un cliente por cualquier canal.
- Descuentos y cupones.
- Historial de compras en el chat web sin una identidad probada (D12), y las compras hechas con un vendedor en la web.
- Las ventas de SAP sin cliente identificado: no se pueden atribuir a nadie.
- Cambiar qué ve el vendedor de un cliente (ADR-065) o los resúmenes periódicos (ADR-072).

## Consecuencias

- Un cliente que compra por la web y por un vendedor pasa a ser un solo cliente, con todo lo que tiene.
- La calidad de las recomendaciones depende del grafo firmado: una relación mal revisada produce una mala sugerencia a
  muchos clientes a la vez. Por eso solo cuentan las relaciones revisadas.
- El Perfil de cliente deja de responder sin credencial. Quien lo consumía sin credencial deja de funcionar hasta
  recibir la suya.
- **Deudas que quedan a la vista:**
  - la lectura de la tienda usa por ahora una copia de la tienda, no la tienda viva; pasar a la tienda viva es un
    cambio de configuración que decide el owner;
  - la fecha de un pedido web se guarda con la hora local de la tienda;
  - un cliente que solo existe en SAP no tiene nombre ni contacto: se le puede reconocer por RUT, pero no escribirle;
  - el motor lee el grafo con la credencial de lectura compartida; le corresponde una propia.
