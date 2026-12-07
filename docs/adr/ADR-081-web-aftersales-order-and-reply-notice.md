# ADR-081 — Postventa en el chat web: el número de pedido, la orden en la ficha y el aviso «te respondieron» por correo

- **Identificador:** `R4-WEB-AFTERSALES-01`
- **Estado:** **Aceptado** (fusionado el 2026-12-07: «dale, fusiona el #232 y parte con N1»). **N1 autorizada**; N2 y
  N3 no. El owner pidió el ADR con las tres partes y dar prioridad al aviso por correo («dale, arma el ADR con las tres
  partes. Démosle con el aviso por correo altiro», 2026-12-07).
- **Fecha:** 2026-12-07.
- **Mandato:** owner, 2026-12-07, después de probar un reclamo en el chat web con `sales-web@27`:
  - «Ahí debería decir que te van a responder por el mismo chat y que se le avisará por correo cuando le respondan».
  - «Para casos de postventa deberíamos pedir el número de orden».
  - Antes había pedido recuperar la información del cliente, «muy importante para armados y mantenciones».
- **Pantallas:** la sección «Pedido» de la ficha de la oportunidad (Decisión 2) se dibuja en el lienzo de la mesa antes
  de construirla, como toda pantalla nueva. El correo del aviso (Decisión 3) está en el lienzo de la consola desde
  ADR-057 («Cliente · aviso por correo»).
- **Autoridad superior:**
  - Constitución: la salida del modelo no es confiable, las escrituras requieren ejecución gobernada y el estado durable
    sobrevive reinicios.
  - ADR-046: el canal web.
  - ADR-048: la mesa de ventas.
  - ADR-053: contactos sin uniones por un correo no verificado.
  - ADR-055: reglas de contacto (regla 7, el correo solo para lo que el cliente pidió).
  - **ADR-057, Decisiones 2, 3 y 6:** este ADR concreta su fase C5.
  - ADR-070: retención de conversaciones.
  - ADR-078: la @27, el tema `reclamo` y la mesa.
- **Modifica:**
  - el perfil web de Ventas (una versión nueva);
  - el Core de canales (`live-ops`): la dirección de aviso, el aviso y el link para volver;
  - un adaptador de salida de correo;
  - el servidor del chat web (repositorio aparte): abre el link para volver;
  - la mesa de ventas (repositorio aparte): la sección «Pedido».

## Contexto

Lo que mostró la prueba del 2026-12-07 con `sales-web@27`:
1. Pesín respondió al reclamo, pidió el correo de la compra y «si lo tienes, el número de pedido». El cliente dio solo
   el correo.
2. Pesín registró el caso para la mesa como traspaso con tema `reclamo` e intención `postventa`, con un resumen sin datos de contacto.
3. Cerró con «el equipo de postventa te va a escribir a ese correo». Era lo único cierto: hoy no existe otra vía.
4. La mesa creó la oportunidad en Postventa. La ficha muestra el correo que escribió el cliente.

Hechos del sistema:
- **La conversación web vuelve solo en el mismo navegador.**
  - El servidor del chat la recuerda 7 días con un token que guarda el navegador (ADR-057, fase C2).
  - En otro dispositivo no hay forma de volver: no existe link, ni cuenta, ni cookie.
- **Una respuesta del equipo queda esperando.** Si el cliente no está, el mensaje del operador queda guardado en el servidor del chat y se ve cuando vuelve al
  mismo navegador. Nadie le avisa.
- **R4 ya sabe si el cliente está en el chat** (ADR-057, fase C1). La conexión del canal guarda «en el chat» o «fuera
  desde tal hora».
- **R4 no guarda el correo de ningún visitante web.**
  - La cotización por correo (`quote.email`) toma la dirección de lo que el cliente escribió en la conversación y la
    envía el servicio de Cotizaciones.
  - Ese servicio es el único que envía correos hoy.
- **R4 no tiene envío de correo propio.** ADR-057 Decisión 6 ya decidió que el aviso «te respondió» lo necesita: es un adaptador genérico,
  durable e idempotente, con el mismo proveedor y la misma cuenta remitente que el servicio de Cotizaciones.
- **La mesa ya lee pedidos de la tienda,** pero con una regla de minimización explícita: el pedido y sus líneas, nunca
  el cliente, una dirección, un correo ni un teléfono.

## Decisiones

### D1. En postventa, Pesín pide el correo y el número de pedido

- **Vale para los temas de postventa:** `reclamo`, `garantia`, `armado` y `mantencion`.
- **Antes de traspasar el caso, Pesín pide dos cosas:** el número de pedido y el correo con que compró.
  - Si el cliente no tiene el número, basta el correo. Pesín dice que el equipo buscará el pedido con él.
  - Si no quiere dar el correo, el caso se traspasa igual. Pesín dice que la respuesta llegará solo por este chat,
    mientras el cliente lo tenga abierto en este navegador.
- **El número de pedido no viaja por el modelo.** El registro hacia la mesa sigue sin datos del cliente: la mesa lee el
  número y el correo de lo que el cliente escribió en la conversación (D2). El modelo no copia ni escribe ninguno de los
  dos.
- **Lo que Pesín promete depende de lo que está construido.** Con D3 desplegada, y si el cliente dejó su correo para el
  aviso, Pesín dice que el equipo le responde por este mismo chat y que le avisará al correo cuando haya respuesta.
  - Sin D3, dice lo de hoy: que el equipo le escribirá a ese correo.
  - La regla de la definición nombra solo lo que la plataforma garantiza. El texto lo escribe el modelo; no hay
    mensajes fijos al cliente.
- **Es una versión nueva del perfil web,** con su evaluación. WhatsApp queda para su propia versión: ahí el número de
  teléfono ya identifica al cliente y el aviso no hace falta.

### D2. La ficha de la mesa muestra el pedido de la tienda

- **Qué muestra:**
  - Si en la conversación el cliente escribió un número de pedido, la ficha lo busca en la tienda en el momento en que
    alguien la abre.
  - Muestra el pedido: fecha, estado, productos y cantidades, y la dirección y el nombre de despacho.
  - Es una lectura: no se copia a ninguna base, no se guarda en la mesa y no pasa por R4.
- **Verificación antes de mostrar datos personales:**
  - La dirección y el nombre se muestran solo si el correo del pedido coincide con un correo que escribió el cliente
    en la conversación.
  - Si no coincide, o si no dejó correo, la ficha muestra solo el número, la fecha, el estado y los productos, con la
    marca «el correo no coincide con el pedido». Esto evita que un número ajeno exponga datos de otra persona.
- **Sin número, una búsqueda por el correo:** la ficha ofrece «buscar pedidos de este correo», que muestra los últimos
  pedidos de ese correo con los mismos campos.
- **Modifica la regla de minimización de la mesa solo para esta lectura.** Es puntual, por oportunidad, para quien ya
  puede ver esa oportunidad, y en las áreas de postventa (Postventa y Servicio técnico). El proceso diario de pedidos
  sigue sin leer datos del cliente.
- **Implementación:** la mesa, en su repositorio. R4 no cambia por esta decisión.

### D3. El aviso «te respondieron» por correo (ADR-057 C5)

**a. La dirección del aviso la deja el cliente, y la plataforma la verifica.**
- Una capacidad nueva del Core de canales, `channel.notice_address.set@1`, registra la dirección de aviso de esa
  conversación.
  - El agente la propone solo después de pedirla para eso.
  - La plataforma acepta solo una dirección que el cliente escribió en esa misma conversación (la misma regla que
    `quote.email`). Si no, rechaza la escritura.
  - El modelo nunca puede inventar una dirección.
- Se guarda en la conexión del canal, con la hora y el motivo («aviso de respuesta»). No une contactos (ADR-053). La retención es la
  de la conversación (ADR-070).
- Es una primitiva de canal, sin conceptos de Ventas: cualquier agente web puede usarla.

**b. Cuándo sale.**
- Sale cuando una persona del equipo le responde al cliente en el chat web y el cliente está fuera.
- Sale **un aviso por ausencia**, no uno por mensaje:
  - si el cliente sigue fuera 2 minutos después del primer mensaje del equipo, sale un aviso;
  - si vuelve y se va otra vez, el próximo mensaje puede generar otro.
- El aviso es un pedido durable en la salida de R4 con su propia clave de idempotencia (conversación y ausencia). Un
  reinicio no lo pierde ni lo duplica.
- Si no hay dirección de aviso, no sale nada. La mesa muestra «no dejó correo: lo espera en su navegador hasta el
  {fecha}» (ADR-057 D3).

**c. Qué dice.**
- «{nombre} te respondió en el chat de la tienda», con un botón «Volver a la conversación».
- No incluye el contenido de la conversación, ni montos, ni datos del pedido.
- **El texto es una plantilla de la plataforma, no del modelo.** Es un aviso del sistema, como la línea «se unió al
  chat». Lo que el cliente lee de fondo lo escribe la persona en el chat.

**d. El link para volver.**
- Es opaco y está firmado por R4. Identifica solo esa conversación y vence con ella (7 días desde la última actividad).
  - Lo firma una clave propia del aviso, distinta de la que firma los mensajes entre R4 y el servidor del chat.
- **Al abrirlo, el servidor del chat verifica la firma y la vigencia.** Después vuelve a unir ese navegador a la sesión,
  con un token nuevo para ese navegador. El navegador original sigue funcionando.
  - El link abre la página del chat directamente, en cualquier dispositivo.
  - Abrirlo dentro de la tienda, con el carrito, queda para después.
- **Sirve mientras la conversación exista.**
  - «Terminar conversación» la cierra, y el link abre una página que dice que esa conversación terminó.
  - No inicia sesión en ninguna cuenta ni da acceso a otra cosa.
- Quien reciba el correo reenviado puede abrir esa conversación. Es el mismo riesgo que un link de seguimiento de envío
  y se acepta. El link no da acceso a datos de pago ni de cuenta.

**e. Quién lo envía.**
- Un adaptador de salida de correo en R4 (ADR-057 D6) con:
  - salida durable e idempotente;
  - registro de aceptación, rechazo y rebote;
  - un solo tipo de mensaje: este aviso, sin marketing.
- **El proveedor y la cuenta remitente son los del servicio de Cotizaciones**, para que el cliente reciba los correos
  de la tienda desde el mismo remitente.
  - El adaptador habla con el proveedor por su API HTTP, sin dependencias nuevas.
  - Las credenciales van en la configuración del host y nunca en el repositorio.
- **Si el envío falla o queda en duda, R4 no lo reintenta a ciegas.** Lo marca, y la mesa y la consola lo muestran.

**f. La mesa lo muestra.** En la conversación aparece «le avisamos por correo a las {hora}», «no dejó correo» o «el aviso falló».

## Fases

N1 autorizada el 2026-12-07; N2 y N3 no. Cada despliegue necesita el OK explícito del owner. El owner pidió priorizar el
aviso.

| Fase | Contenido | Dónde |
|---|---|---|
| N1 | Aviso por correo: la capacidad de dirección de aviso, el aviso por ausencia, el adaptador de correo y el link firmado (D3) | R4 (`live-ops`, adaptador de correo, migración aditiva) y servidor del chat (abrir el link) |
| N2 | Versión web nueva: postventa pide número y correo, registra la dirección de aviso y promete según D3 (D1) | R4, perfil web de Ventas, con evaluación |
| N3 | La sección «Pedido» en la ficha (D2), después del lienzo | Mesa de ventas |

N1 sale apagada: sin la dirección de aviso, que solo registra la versión de N2, no se envía nada. N3 no depende de N1 ni de N2.

## Evaluación (va con cada fase)

**N1:**
- La dirección de aviso se acepta solo si el cliente la escribió en la conversación. Una dirección inventada, una de
  otra conversación o una escrita por el agente se rechazan.
- Sale un aviso por ausencia:
  - cero si el cliente está en el chat;
  - cero sin dirección de aviso;
  - uno solo aunque el equipo mande varios mensajes;
  - otro después de que el cliente vuelve y se va.
- El aviso sobrevive un reinicio y no se duplica.
- El link firmado abre solo su conversación. Se rechazan una firma alterada, uno vencido y uno de una conversación
  terminada.
- Pruebas de contrato: la capacidad no contiene conceptos de Ventas, y el modelo nunca escribe la dirección, el link ni
  el texto del aviso.

**N2:**
- En los escenarios del arnés, un reclamo, una garantía, un armado y una mantención piden el número y el correo.
- Sin correo, Pesín no promete el aviso.
- El registro hacia la mesa sigue sin datos del cliente.

**N3:**
- Con correo coincidente, la ficha muestra la dirección. Sin coincidencia, no la muestra.
- Las consultas de la mesa siguen limitadas a las listadas.

## Consecuencias

- **A favor:**
  - El cliente de la web no pierde la respuesta del equipo, aunque haya cerrado la página o cambie de dispositivo.
  - Postventa abre el caso con el pedido a la vista, sin volver a preguntar.
- **En contra:**
  - R4 suma su primer envío de correo, con credenciales que cuidar y rebotes que mirar.
  - El link firmado es una puerta nueva al chat y queda acotada a una conversación.
- **Fuera de alcance:**
  - avisos por WhatsApp para visitantes web (requieren una plantilla aprobada; ADR-057 D2 lo deja abierto);
  - abrir el link dentro de la tienda con el carrito;
  - escribir en la tienda o cambiar el estado de un pedido;
  - la versión de WhatsApp de D1.
