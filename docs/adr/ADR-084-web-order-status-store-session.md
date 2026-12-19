# ADR-084 — Pesín ve el estado del pedido en el chat web, con la sesión iniciada en la tienda

- **Identificador:** `R4-WEB-ORDER-STATUS-01`
- **Estado:** Propuesto.
- **Fecha:** 2026-12-11.
- **Mandato:** owner, 2026-12-11.
  - Pidió que Pesín resuelva más y derive menos.
  - Propuso «obtener los datos de compras según el mail si es que tiene la sesión loggeada, pero que sólo los busca
    pesín si el cliente pregunta explícitamente por algún pedido y ahí se confirma el correo».
  - Lo aprobó con «dale con completar la 4».
  - Dejó con SAC la coordinación de despachos y armados y los precios de servicios, porque esa información no está
    estandarizada.
- **Autoridad superior:**
  - Constitución: la salida del modelo no es confiable y el estado durable sobrevive reinicios.
  - ADR-046: el canal web.
  - ADR-053: sin uniones de contactos por un correo no verificado.
  - ADR-081: postventa en el chat web.
  - **ADR-083 D12, camino 1:** este ADR define la constancia de sesión que ese camino describe y la usa para otro fin.
    No marca hecha la fase P14 de ADR-083, que sigue siendo para recomendar.
- **Modifica:**
  - el Core de canales (`live-ops`): una cuenta verificada en la conexión del canal;
  - el adaptador del canal web: un evento nuevo;
  - el pack de Ventas: una capacidad de lectura y una versión web nueva;
  - el Perfil de cliente (repositorio aparte): una ruta de lectura con su permiso;
  - el servidor del chat web y el módulo de la tienda (repositorio aparte).

## Contexto

- **Qué pasa hoy.** «¿Dónde está mi pedido?» y «todavía no me llega» son de las preguntas de postventa más comunes. La
  versión web vigente da el plazo de despacho y el link de seguimiento de la tienda. Si el plazo ya pasó, deriva el
  caso. Pesín no ve ningún pedido.
- **Un correo escrito no prueba nada.** Cualquiera puede escribir el correo de otra persona (ADR-083 D12). Lo que sí
  prueba quién es el visitante es la sesión iniciada en la tienda: la tienda ya le muestra sus pedidos en «Mi cuenta».
- **Los estados de la tienda son parciales.**
  - Los pedidos que van con un transportista externo quedan en el estado de entrega al transportista o en «Enviado».
    Casi nunca se marcan como entregados.
  - Casi ningún pedido guarda número de seguimiento.
  - Todos los cambios de estado son manuales.
  - Lo único confiable es el **último estado registrado y su fecha**. El historial de cambios tampoco sirve como
    fuente.
- **El Perfil de cliente ya lee estados.** Ya da el estado de un pedido por referencia, verificando que sea de esa
  cuenta. No tiene una lectura de «los pedidos recientes de una cuenta, con su estado, sin datos personales».

## Decisiones

### D1. La prueba es una constancia de sesión firmada por la tienda

- **La firma el servidor de la tienda**, nunca el navegador, con una clave que solo tienen la tienda y R4. El servidor
  del chat la transporta sin poder leerla ni falsificarla.
- **Formato:** `s1.<carga en base64url>.<firma en base64url>`.
  - La firma es HMAC-SHA256 con la clave de la tienda sobre `r4-store-session|s1|<carga en base64url>`.
  - La carga es JSON con estos campos:

  | Campo | Qué es |
  |---|---|
  | `v` | `1` |
  | `shop` | la tienda que firma (producción o pruebas) |
  | `sub` | la cuenta de la tienda, o `null` si no hay sesión iniciada |
  | `hint` | el correo de la cuenta enmascarado (`an***@ejemplo.cl`), o `null` |
  | `conv` | la conversación del chat a la que pertenece |
  | `iat`, `exp` | emisión y vencimiento, en segundos; vence a los 10 minutos |

- **Se renueva** cada vez que el visitante abre una página de la tienda con el chat abierto. También se renueva cuando
  el chat empieza una conversación.
- **R4 la acepta solo si** se cumplen las cuatro condiciones:
  - la firma es válida;
  - no venció;
  - la tienda es la configurada;
  - `conv` es la conversación por la que llegó el evento.

  En cualquier otro caso la descarta, sin efecto. R4 nunca acepta una cuenta que venga del navegador, del servidor del
  chat o del modelo.
- **Cerrar sesión corta la lectura.** Si la constancia nueva trae `sub: null`, R4 borra la cuenta de esa conversación
  desde ese momento. Una constancia vencida también deja de valer.
- **Riesgo aceptado:** en un computador compartido con la sesión abierta, otra persona ve lo mismo que en «Mi cuenta» de
  la tienda.

### D2. El camino de la constancia

1. **El chat la pide:** cuando tiene una conversación, avisa a la página de la tienda con un mensaje entre ventanas, con
   la referencia de esa conversación.
2. **La tienda la firma:** la página la pide a un controlador del módulo, en la misma tienda, con el token de la
   tienda. Si el visitante tiene sesión, el módulo firma su cuenta; si no, firma `sub: null`.
3. **El servidor del chat la reenvía:** la recibe en una ruta propia y verifica solo que `conv` sea la conversación
   actual de esa sesión. La manda a R4 como un evento `store_session`, firmado como los demás eventos del canal.
4. **R4 la verifica y la guarda en la conexión del canal.** Es una pieza genérica del Core: una «cuenta verificada»,
   con emisor, referencia, pista visible y vencimiento, sin conceptos de Ventas. No une contactos (ADR-053) y vale solo
   para esa conversación.

### D3. Pesín busca pedidos solo si el cliente pregunta por uno suyo, y confirma la cuenta antes

- **Cuándo:** el cliente pregunta por un pedido suyo, por ejemplo dónde está, si ya salió o por qué no llega. Pesín no
  ofrece mirar pedidos de entrada ni los usa para vender.
- **Primero confirma la cuenta:** «¿Busco los pedidos de tu cuenta an\*\*\*@ejemplo.cl?», con las opciones «Sí» y «No».
  Solo con un «sí» del cliente pide la lectura.
  - Esa confirmación la pidió el owner y la mide el examen.
  - La seguridad no depende de ella: la sesión ya prueba la cuenta.
- **Sin sesión, o si dice que no:** Pesín sigue como la versión anterior. Da el plazo y la página de seguimiento de la
  tienda, y pide el correo para pasar el caso. No comenta por qué no ve el pedido.
- **Una capacidad de lectura, sin datos de identidad del modelo.**
  - Con `confirmed: false` devuelve solo si hay sesión y la pista del correo.
  - Con `confirmed: true` devuelve los pedidos.
  - En ambos casos la cuenta sale de la conexión del canal, nunca del modelo.
  - Toda falla, sea sin sesión, constancia vencida o Perfil caído, se ve igual: «sin sesión».

### D4. Qué lee y qué recibe el modelo

- **Solo pedidos de la tienda de esa cuenta:** hasta 5, de los últimos 120 días. Sin el cruce con SAP ni con otras
  cuentas (ADR-083 D12).
- **Por cada pedido, el modelo recibe:**
  - la referencia;
  - la fecha de compra;
  - los nombres de los productos;
  - el último estado registrado, con el nombre que ve el cliente, y su fecha;
  - el modo de despacho.

  Recibe la referencia, a diferencia de ADR-083 D12, porque el cliente necesita saber de qué pedido le hablan, y la
  referencia es suya.
- **Nunca recibe** montos, dirección, correo completo, RUT, teléfono ni nombres de personas.
- **Responde el Perfil de cliente** con un permiso propio para esta lectura. R4 no lee la tienda.

### D5. Cómo lo dice: el último estado conocido, sin inventar

- Pesín dice el estado como **último registro y su fecha**. Por ejemplo: «tu pedido del 3 de diciembre se entregó a
  Blue Express el 5».
- **Nunca afirma que un pedido llegó** si el estado no es de entrega. **Nunca afirma que no llegó:** la tienda casi
  nunca registra la entrega de los transportistas.
- **Con el plazo de despacho firmado de la tienda** calcula si todavía está en plazo.
  - **En plazo:** se lo dice y no deriva nada.
  - **Plazo vencido, estado detenido, retiro listo hace días, o el cliente sigue sin respuesta:** pasa el caso a
    postventa con la referencia del pedido, como en ADR-081.
- **Lo que necesita una persona sigue igual:** coordinar el día de despacho o armado, precios de servicios, un pedido
  dañado o incompleto. Va a SAC o a postventa, como en la versión anterior.

## Fases

| Fase | Qué | Estado |
|---|---|---|
| F1 | Este ADR | Autorizada |
| F2 | Perfil de cliente: la lectura de pedidos recientes con estado y su permiso | Autorizada |
| F3 | R4: la cuenta verificada en el Core, el evento web, la capacidad y una versión web nueva, **sin activar** | Autorizada |
| F4 | Servidor del chat: la ruta que recibe la constancia y la reenvía | Autorizada |
| F5 | Módulo de la tienda: el controlador que firma y la página que la pide. Sale **después del lanzamiento** del chat web | Autorizada para construir; instalar necesita al owner y a TI |
| F6 | Activar: claves en la tienda y en R4, la versión web nueva y el texto de privacidad | **No autorizada** |

## Evaluación (va con cada fase)

- **F2:**
  - la ruta exige su permiso;
  - devuelve solo pedidos de esa cuenta;
  - no devuelve montos, dirección ni correo;
  - una cuenta sin pedidos y una que no existe responden igual.
- **F3:**
  - se rechaza una constancia con firma falsa, vencida, de otra tienda o de otra conversación;
  - una constancia sin sesión borra la cuenta;
  - sin cuenta, la capacidad responde «sin sesión»;
  - la salida al modelo no tiene montos, correo completo ni dirección;
  - el examen con el modelo real cubre:
    - confirma la cuenta antes de leer;
    - pedido en plazo, sin derivar;
    - pedido con plazo vencido, derivado con la referencia;
    - estado de transportista sin entrega registrada, sin afirmar entrega;
    - sin sesión, como la versión anterior.
- **F4:**
  - el servidor del chat descarta una constancia de otra conversación;
  - reenvía sin modificar.
- **F5:**
  - sin sesión firma `sub: null`;
  - con sesión firma la cuenta y el correo enmascarado;
  - exige el token de la tienda y POST.

## Consecuencias

- Pesín resuelve el «¿dónde está mi pedido?» de quien compró con cuenta y tiene la sesión abierta. Quien compró como
  invitado sigue usando la página de seguimiento.
- Mejores estados en la tienda harían mejores respuestas. Cerrar los pedidos de transportistas y guardar números de
  seguimiento no es parte de este ADR.
- La constancia de D1 es la que ADR-083 D12 puede usar después para recomendar, con su propia fase y autorización.
- El texto de privacidad del chat web debe decir que, si el cliente inicia sesión y lo pide, Pesín ve sus pedidos de la
  tienda para responderle. El owner lo revisa antes de F6.
