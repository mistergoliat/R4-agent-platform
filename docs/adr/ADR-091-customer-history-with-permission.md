# ADR-091 — Compras anteriores en la conversación, solo con permiso

- **Identificador:** `R4-CUSTOMER-HISTORY-PERMISSION-01`
- **Estado:** **Propuesto.** Construido y probado en desarrollo, **apagado** por defecto. Encenderlo es una decisión del
  owner y necesita lo que dice «Qué falta para encenderlo».
- **Fecha:** 2026-12-24.
- **Autoridad superior:** Constitución («la salida del modelo no es confiable»; el estado durable sobrevive a un reinicio;
  no se guarda el razonamiento del modelo); ADR-070 (retención); ADR-084 (sesión de la tienda en el chat).
- **Reemplaza la forma de:** la propuesta del PR #242, donde el modelo pedía las compras con una capacidad. Se
  conserva su lector HTTP; se descarta la capacidad.

## Contexto

Un cliente que inició sesión en la tienda y abre el chat recibe hoy la misma ayuda que un desconocido. Con sus compras,
el agente puede recomendar algo que complemente lo que ya compró y decir por qué. Pero usar esas compras exige permiso, y
ese permiso no lo puede decidir ni interpretar un modelo.

## Decisión

1. **La plataforma decide; el modelo no participa.** No hay capacidad nueva ni versión nueva del agente. Una fuente de
   contexto agrega las compras solo mientras hay un permiso vigente. El modelo no puede pedirlas, y tampoco sabe si se
   negaron ni por qué.
2. **El permiso es un acto en un control del chat.** Llega como evento `data_use` del canal, firmado como los demás.
   Una frase en la conversación («sí, autorizo») nunca es un permiso.
3. **Cinco propósitos separados:** analítica web, personalizar la conversación, personalización persistente,
   segmentación y contacto saliente. Permitir uno no permite otro. El chat solo acepta el segundo; los otros cuatro no
   tienen control ni lectura.
4. **Registro que solo agrega** (`data_use_permissions`, migración 0043): propósito, alcance, estado, quién acreditó la
   identidad (nunca la cuenta), origen, versión del aviso, evento que lo prueba, fecha y vigencia.
5. **Cerrado ante cualquier duda.** Sin compras si: nunca se preguntó, se negó, se revocó, venció, cambió el aviso, la
   sesión terminó, cambió la cuenta, la cuenta es ambigua o algún servicio no responde. El agente sigue con el catálogo
   público y con lo que el cliente declare, sin mencionar que hubo una consulta.
6. **Dura lo que dura la conversación**, con un máximo de 12 horas.
7. **Se comprueba tres veces:** antes de leer, después de leer y al despachar la respuesta.
8. **Revocar termina el caso.** Se cancela la tarea, se cierra la conversación y no sale la respuesta que se estaba
   escribiendo. Lo siguiente que escriba el cliente abre un caso limpio. Lo mismo ocurre si cierra sesión o cambia de
   cuenta. Un caso que ya tiene una persona no se cancela: queda en sus manos.
9. **Nada de lo leído se guarda.** El contexto almacenado conserva que hubo un dato con permiso, no su contenido. Las
   respuestas escritas con ese dato no vuelven como contexto de conversaciones posteriores.

### Qué recibe el agente

Nombre, clave de catálogo y mes de la última compra; y sugerencias de productos que otros compraron junto con eso, con la
marca de calce: revisado, no hace falta (nada de uno se monta en el otro) o sin revisar. Sin revisar, el agente tiene que
aclarar la medida o no afirmarlo. Se rearma con lista de campos permitidos.

**Nunca recibe:** contacto, RUT, montos, frecuencia, segmento, puntaje ni el identificador del cliente.

### Qué prueba una sesión de la tienda

Prueba la cuenta, no el RUT ni el teléfono escritos en ella. Desde la web solo se leen los pedidos de esa misma cuenta. Si
comparte una clave de identidad con otra cuenta, la respuesta es «ambigua» y no se muestra nada.

### Haber comprado no es tener

El texto que acompaña al dato lo dice: hay que preguntar cuando importe, y lo que el cliente diga ahora manda. Si ya
corrigió «no lo tengo» en el CRM, ese producto y sus sugerencias no llegan.

### Qué sabe el chat

La respuesta del puente a un evento de sesión o de permiso trae `dataUseState`: `unavailable`, `ask`, `declined` o
`active` (con su término). El servidor decide y el chat solo dibuja. No dice qué cuenta ni por qué.

### Referencia de cada producto recomendado

Con `R4_SUGGESTION_REFERENCES=on`, al despachar una respuesta del agente la plataforma pide al motor una referencia por
cada tarjeta del texto, con permiso o sin él, y la firma con la llave de la sesión de la tienda:

`g1.<base64url {r: referencia, p: producto, a: variante, c: conversación, e: vencimiento}>.<base64url HMAC-SHA256>`

Viaja al lado del texto, en `suggestions`. El modelo no la ve ni la escribe. El motor recibe un resumen de la
conversación, nunca la conversación ni la cuenta. Si el motor no responde, la respuesta sale igual, sin referencias.
Lo que recomienda una persona del equipo no lleva referencia. Vence a las 12 horas.

**Permiso para usar las compras no es permiso para medir.** La referencia existe siempre, pero solo la tienda decide si
guarda algo de ella, según una elección aparte del visitante. R4 no registra exposiciones ni ventas.

## Configuración

| Variable | Efecto |
|---|---|
| `R4_WEB_DATA_NOTICE_VERSION` | Versión del aviso vigente. Sin ella no se acepta ningún permiso; negar o revocar sí |
| `R4_CUSTOMER_HISTORY=on` | Conecta la fuente. Exige el aviso, la sesión de la tienda y los dos servicios |
| `R4_SUGGESTION_REFERENCES=on` | Una referencia firmada por producto recomendado. Exige la llave de la sesión de la tienda y los dos servicios |
| `R4_CUSTOMER_PROFILE_*`, `R4_OPPORTUNITY_ENGINE_*` | Dirección y token de cada servicio |

Solo para el canal web. Cualquier otro canal se niega a arrancar con esta opción.

## Evaluación

`tests/integration/customer-history-permission.test.ts` corre el recorrido completo (evento del canal, base de datos,
trabajador, despacho) con un **modelo simulado y clientes inventados**: con permiso, sin permiso, identidad ambigua,
servicio caído, referencias, estado del control, revocación, revocación mientras se escribe, cierre de sesión, otros propósitos y aviso anterior. Un
producto marcado se busca en **todas las tablas y en los registros**: si aparece, es una fuga.

Tres protecciones se quitaron de a una para comprobar que las pruebas las detectan: borrar el contenido al guardar,
terminar el caso al revocar y excluir respuestas anteriores. En los tres casos fallaron las pruebas esperadas.

**No está medido:** si un modelo real explica bien la recomendación ni si vende más. Lo primero necesita el examen del
agente con el modelo de producción; lo segundo, un experimento.

## Límites conocidos

- **El proveedor del modelo ve las compras** mientras redacta. Rigen sus plazos de retención, no los nuestros.
- **La copia en memoria** de una lectura revocada deja de usarse de inmediato y se borra en la lectura siguiente.
- **Una respuesta ya enviada no se puede retirar.** Revocar solo detiene lo que viene.
- **Las correcciones dichas en el chat** valen para esa conversación. Solo las registradas en el CRM quedan para después.
- **Un caso tomado por una persona** conserva el resumen de trabajo que el agente ya había escrito.

## Qué falta para encenderlo

1. Texto del aviso, revisado y firmado por el owner.
2. El control en el chat (permitir, negar, dejar de usar), que va en el módulo de la tienda.
3. Publicar la lectura por cuenta en Customer Profile y la ruta de conversación en el motor de oportunidades.
4. Examen del agente con el modelo de producción.

## Alternativas descartadas

- **Capacidad que el modelo pide (PR #242).** Deja al modelo decidir cuándo consultar y obliga a responderle un rechazo,
  que revela que existe una cuenta.
- **Leer por teléfono en la web.** El teléfono de una cuenta lo escribe el usuario; no lo prueba la sesión.
- **Guardar el perfil dentro de R4.** Crearía una segunda copia de datos personales que también habría que revocar.
