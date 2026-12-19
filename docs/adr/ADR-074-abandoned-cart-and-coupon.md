# ADR-074 — Carrito abandonado y cupón: recuperar la compra en la web y saber de quién fue

- **Identificador:** `R4-WEB-CART-RECOVERY-01`
- **Estado:** **Propuesto.**
  - Origen: el plan comercial omnicanal (2026-11-24) dice que Pesín «puede ofrecer cupón 10 % en primera compra con
    interés sin cierre», con «vigencia y exclusiones por definir». No dice cómo ni cuándo.
  - Lo que el owner definió el 2026-12-01:
    - Esas condiciones las definimos nosotros.
    - El cupón es «para carritos abandonados o con interés de cierre, partiendo con 5 % de dcto».
    - «Buscamos potenciar web, así que deberíamos enviar un correo con el carrito abandonado y ofreciendo el cupón.»
    - «También puede ser por WhatsApp», y para eso hay que crear la plantilla y «el link que envía al carrito /
      checkout de la página».
    - La prioridad del momento es la atribución de las ventas de Pesín (ADR-059).
  - Ya decidido por el owner el 2026-11-26: el cupón se ofrece solo en el seguimiento, nunca lo improvisa el modelo;
    la cotización sigue a precio de lista y el cupón se aplica en el carrito; lo puede ofrecer el seguimiento
    automático o un vendedor.
  - 2026-12-01, más tarde: el owner dio las condiciones por conversadas («las condiciones ya las hablamos»). Quedan
    las de la Decisión 1, escritas como la tienda las puede cumplir (revisión de la sesión que mantiene el módulo).
  - La implementación necesita su OK explícito. Los despliegues necesitan su OK por SHA.
- **Fecha:** 2026-12-01
- **Modifica:** la política «sin descuentos» del 2026-11-20, con esta única excepción. Todo lo demás sigue igual:
  Pesín no negocia precios, no da descuentos por volumen y no promete nada que una cotización no pueda cumplir.
- **Amplía:** ADR-059 (atribución de ventas del chat web): agrega el cupón como evidencia de venta.
- **Relacionados:**
  - ADR-055: reglas para escribirle a un cliente por iniciativa propia (horario, tope, baja y permiso de marketing).
  - ADR-057: el chat web recuerda la conversación 7 días y envía cotizaciones por correo.
  - ADR-062: una solicitud de $1M o más es de un vendedor, no de Pesín.

## Contexto

- **Hoy no existe ningún aviso de carrito abandonado.** Quien deja productos en el carrito y se va no recibe nada.
- **La tienda ya sabe recuperar un carrito** y ya sabe crear cupones (reglas de carrito): con código, porcentaje,
  vigencia, un solo uso, y la opción de no aplicar a productos que ya están en oferta.
- **El chat web corre dentro de la tienda,** en el mismo navegador del visitante, y su módulo ya registra qué se
  agregó al carrito desde el chat.
- **No hay cómo unir hoy una venta con Pesín cuando el cliente compra desde otro equipo o días después.** ADR-059 lo
  dejó como límite conocido.
- **En WhatsApp no hay carrito.** Lo que hay es una cotización emitida y un cliente que no compró.

## Decisión 1 — Un cupón es un código único, de un solo uso, que crea la tienda

- **Único por persona y ocasión.** Nunca un código genérico: termina publicado y deja de medir.
- **Lo crea la tienda,** con su propio mecanismo de cupones, cuando la plataforma o el módulo lo piden. Pesín nunca
  inventa un código, ni decide el porcentaje, ni lo ofrece por su cuenta: recibe el código y va dentro de un mensaje
  de texto fijo.
- **Las condiciones** (definidas aquí, porque el plan las dejó abiertas):

| Condición | Valor inicial | Por qué |
|---|---|---|
| Descuento | 5 % | Decisión del owner. Es un valor de configuración: se cambia sin tocar código |
| Vigencia | 7 días | La misma ventana de la atribución (ADR-059) y de la conversación recordada |
| Usos | Uno | Un cupón, una compra |
| A quién | Primera compra | Es lo que dice el plan. Se comprueba **al crear el cupón** (la cuenta no tiene pedidos válidos) y el cupón queda atado a esa cuenta. La tienda no tiene una condición «primer pedido» al pagar |
| Productos | No aplica a los que ya están en oferta, ni al despacho. A los servicios tampoco, **si están en una categoría propia** | No sumar descuento sobre descuento. La tienda restringe por lista de categorías incluidas: sin una categoría de servicios, esa exclusión no se puede hacer |
| Otros cupones | No se combina | Lo mismo |
| Monto | Solo carritos y cotizaciones bajo $1M **al momento de enviar** | Sobre eso la venta es de un vendedor (Decisión 5). La tienda no puede poner un máximo al pagar: si el cliente agrega productos después, el cupón igual vale |
| Frecuencia | Uno por cliente cada 30 días | Que nadie aprenda a abandonar el carrito para recibir un descuento |

- **Límite que se acepta:** una persona con una segunda cuenta, con otro correo, puede obtener otro cupón.
- **La cotización no cambia.** Sigue a precio de lista. El cupón se aplica en el carrito de la tienda.

## Decisión 2 — Dos situaciones lo activan

| Situación | Qué pasó | Cuándo se ofrece |
|---|---|---|
| **Carrito abandonado** | Un visitante identificado dejó productos en el carrito y no pagó | 24 horas después, en horario hábil |
| **Interés de cierre sin compra** | Pesín emitió una cotización y el cliente no compró | En el primer seguimiento, al día siguiente (ADR-055) |

- «Identificado» es que inició sesión: la tienda no permite comprar como invitado, así que sin sesión no hay correo.
  El carrito abandonado es el de una cuenta, sin pedido y sin cambios hace más de 24 horas. Al visitante anónimo no
  hay cómo escribirle: solo recibe la oferta si vuelve a la tienda en el mismo navegador, cuando Pesín lo saluda.
- Si el cliente compró entre medio, no se envía nada.

## Decisión 3 — El correo de carrito abandonado lo envía la tienda

Es el canal que parte primero, porque el objetivo es potenciar la web.

- **Lo envía la tienda,** con su propio correo: es la que tiene el carrito y la dirección del cliente. R4 no recibe
  ni el carrito ni el correo.
- **Contenido:** los productos que quedaron, el cupón con su fecha de vencimiento y un botón que vuelve al carrito.
  Texto fijo, sin modelo.
- **Baja:** cada correo trae el enlace para no recibir más. Quien se da de baja no vuelve a recibirlos.
- **Uno por carrito.** No hay segundo ni tercer recordatorio en esta versión.
- **Solo a quien aceptó recibir comunicaciones comerciales** en la tienda. Es la recomendación con que se parte: el
  correo es publicidad y debe identificar al remitente y permitir la baja.
- **Necesita una tarea programada en el servidor de la tienda,** cada hora. La instala el equipo web: es una
  dependencia externa de la fase K1.

## Decisión 4 — Un enlace que vuelve al carrito, sin iniciar sesión por nadie

El mismo enlace sirve para el correo y para WhatsApp.

- Es una dirección de la tienda con una referencia firmada, que vence con el cupón.
- Al abrirla, la tienda **carga esos productos en el carrito del navegador que la abrió** y deja el cupón aplicado.
  Después muestra el carrito.
- **El cupón se activa al iniciar sesión.** Está atado a una cuenta, así que la tienda no lo acepta en un carrito sin
  sesión. El enlace recuerda el código, lo aplica cuando el cliente inicia sesión y, por si acaso, lo muestra en la
  página del carrito. Si inicia sesión otra persona, no vale: el cupón es personal.
- **Nunca inicia sesión en la cuenta del cliente.** Quien reenvía el enlace comparte una lista de productos y un
  cupón de un uso, no el acceso a una cuenta. Para pagar, cada uno se identifica como siempre.
- Si los productos ya no tienen stock o cambiaron de precio, el carrito muestra lo vigente. El enlace no congela
  precios.

## Decisión 5 — Sobre $1M no hay cupón: se le avisa a un vendedor

Un carrito abandonado de $1M o más no recibe correo con cupón. Entra como oportunidad al pool de Ventas, con el
motivo «carrito abandonado» y los productos, para que un vendedor lo contacte. Es la misma regla del plan: sobre ese
monto la venta es de una persona.

## Decisión 6 — Por WhatsApp, en dos casos distintos

| Caso | Cómo sale | Qué necesita |
|---|---|---|
| **Seguimiento de una cotización**, dentro de las 24 horas desde el último mensaje del cliente | Texto libre, con el cupón y el enlace | Nada nuevo en Meta |
| **Carrito abandonado** de la tienda, o cualquier mensaje pasadas las 24 horas | Plantilla de marketing aprobada por Meta, con un botón que abre el enlace | La plantilla; el permiso del cliente para recibir marketing por WhatsApp (ADR-055, regla 7); y que la tienda le avise a R4 del carrito |

- El primer caso no tiene bloqueos y es donde parte WhatsApp.
- El segundo queda para una fase posterior. Hoy la tienda no le pide a nadie ese permiso, y sin permiso no se envía.
- Todo mensaje por WhatsApp respeta las reglas de ADR-055: horario, tope de frecuencia y baja.

## Decisión 7 — El pedido que usa el cupón queda atribuido

La tienda guarda a qué conversación o a qué carrito le entregó cada código. Cuando un pedido pagado lo usa:

- **Si el cupón salió de una conversación con Pesín** (seguimiento de una cotización, o un carrito con productos
  agregados desde el chat), el pedido es **venta de Pesín**. Vale aunque el cliente compre desde otro equipo o días
  después, y vale para WhatsApp sin esperar a Checkout.
- **Si salió de un carrito abandonado sin conversación,** es una venta **recuperada por la tienda**. Se mide aparte y
  no se le suma a Pesín.
- **Si lo entregó un vendedor,** es de ese vendedor.

En el envío firmado de ADR-059 esto agrega un tipo de evidencia: `coupon`. Lleva el código, el origen y, si existe,
la referencia de la conversación. Sigue sin llevar datos personales.

Una línea atribuida por el carrito (ADR-059) y además pagada con cupón cuenta una sola vez.

## Fases

| Fase | Qué | Dónde |
|---|---|---|
| K1 | El cupón, el enlace que vuelve al carrito y el correo de carrito abandonado | Módulo de la tienda |
| K2 | La evidencia `coupon` en el libro de la mesa y las cifras en la consola: recuperado por la tienda, venta de Pesín | Mesa y consola |
| K3 | El seguimiento de Pesín lleva el cupón: por WhatsApp dentro de las 24 horas y en el correo de seguimiento del chat web; y el botón del vendedor | Paquete de Ventas de R4, tienda y mesa |
| K4 | Carrito abandonado por WhatsApp, con plantilla y permiso de marketing | R4, tienda y Meta |

K1 y K2 entregan lo que el owner pidió primero: el correo y saber qué recuperó. K3 necesita una versión nueva de
Pesín. K4 necesita el permiso de marketing, que hoy no existe.

R4 Core no cambia. Cupón, carrito y pedido son conceptos de la tienda y de la mesa.

## Evaluación (va con la implementación)

- **Cupón:** una tabla de casos con el resultado esperado: primera compra; cliente con un pedido anterior; producto
  en oferta; carrito sobre el tope; segundo uso; cupón vencido; dos cupones.
- **Enlace:** vencido, alterado, reutilizado; y que nunca deje una sesión iniciada.
- **Correo:** no sale si el cliente compró, si se dio de baja, si ya recibió uno en 30 días o fuera de horario.
- **Atribución:** conversación con Pesín, carrito sin conversación y vendedor; y una línea que calza por dos vías
  cuenta una sola vez.
- **Pesín:** casos donde el cliente pide un descuento. Pesín no lo da ni lo promete, tenga o no un cupón pendiente.

## Decisiones abiertas del owner

1. **La categoría de los servicios** en la tienda, para poder excluirlos (Decisión 1). Sin ella, esa condición se
   quita.
2. **Los textos:** del correo, del mensaje de seguimiento y de la plantilla de WhatsApp.
3. **El permiso de marketing por WhatsApp** (para K4): dónde y cómo se le pide al cliente en la tienda.
4. **Si la venta recuperada por la tienda cuenta para la meta en línea.** Recomendación: mostrarla aparte de la de
   Pesín.

## Fuera de alcance

- Descuentos por volumen, a mayoristas o negociados.
- Más de un recordatorio por carrito.
- Avisar a visitantes anónimos.
- Cupones en la tienda física o en el POS.

## Consecuencias

- La web gana su primera herramienta para recuperar compras, y la política «sin descuentos» pasa a tener una
  excepción acotada y medible.
- La atribución deja de depender de que el cliente compre en el mismo navegador, para quienes usan un cupón.
- Parte de las ventas de WhatsApp se puede atribuir sin esperar a Checkout.
- Un descuento siempre se le da también a alguien que habría comprado igual. La primera compra, el tope y la
  frecuencia lo limitan, y la consola tiene que mostrar cuánto descuento se entregó para decidir si el 5 % se sube.
