# ADR-089 — El Probador: un solo proceso y cada bot cuando alguien le escribe

- **Identificador:** `R4-TRIAL-CHAT-01`
- **Estado:** **Propuesto.** Implementado en la rama `feat/trial-chat`, solo para QA. No toca ningún canal con clientes.
- **Fecha:** 2026-12-23.
- **Mandato:** el dueño, 2026-12-23: elegir en QA el bot por marca y canal, conversar con él de verdad desde la consola
  («no con respuestas predefinidas») y cargar cada uno cuando corresponda, sin levantar un proceso por marca.
- **Relacionados:** ADR-054 D2 (chat de prueba del taller), ADR-080 (QA en la consola), ADR-085 (skills), ADR-088 (una
  voz por marca). Amplía los dos primeros.

## Contexto

- ADR-088 dejó un agente por marca y red. Quien cuida cada marca tiene que poder hablarle y cambiarle el texto sin un
  despliegue.
- El servidor tiene espacio para unos cientos de megabytes, no para diez procesos más.
- ADR-054 D2 pensó el chat de prueba en una base propia y para un agente a la vez. Después, ADR-080 le dio a la consola un
  lado QA que lee la base de QA, donde corre el chat web de prueba de la tienda.
- Una prueba no puede quitarle mensajes a ese chat, gastar su tope ni competir por la base con lo que atiende clientes.

## Decisión 1 — Un proceso para todos los bots

`npm run production:sales:trial` escucha solo en el propio servidor, para la consola. El primer mensaje a un bot lo carga
con la misma composición que atendería a sus clientes (`createGatewayPlatform` y `createWorkerPlatform`). Quedan cargados
tres como máximo: sale el que lleva más tiempo sin uso cuando otro necesita el lugar, y uno sin uso sale a los cinco
minutos. Uno que está respondiendo no sale nunca. Todos comparten las conexiones a la base del proceso (cinco): cargar un
bot no abre ninguna más. Todo lo durable está en PostgreSQL: un bot que vuelve, o el proceso
después de un reinicio, encuentra sus conversaciones.

## Decisión 2 — Una base propia, y lo firmado se lee de QA

El Probador guarda sus conversaciones en su propia base, que crea y migra él mismo al arrancar. Lo que QA tiene para
todos los bots (conocimiento, skills, grafo de la tienda y datos de producto) lo lee de la base de QA con su usuario de
solo lectura (`R4_QA_DATABASE_URL`, ADR-080 D1). Así prueba lo mismo que hay en QA sin escribir en ella ni compartir con su
gateway web los mensajes por enviar. El proceso entrega también las lecturas de una conversación de ADR-080 D2 sobre su
base, para que la consola muestre qué leyó y qué decidió el bot con la misma página de siempre.

## Decisión 3 — Lo único simulado es el proveedor del canal

El mensaje entra por la recepción del canal, tal como la entrega su adaptador. La respuesta sale por el adaptador real,
con un cliente HTTP que acepta todo y no envía nada. El modelo, el catálogo, el despacho y las llegadas son los reales.
La respuesta que lee la consola agrega los nombres de los productos que el bot leyó: las tarjetas del chat web solo traen el
código.
Un bot de prueba toma del entorno solo lo que su worker necesita; cualquier otro interruptor (contacto, iniciativa,
avisos, retención) queda apagado, también los que se agreguen después.

## Decisión 4 — Un texto es una versión

Lo que una persona cambia a mano viaja con cada mensaje como piezas completas (las partes del prompt o las skills). El
bot con esas piezas es una definición propia e inmutable, numerada desde 1.000.000.000 según el hash de su texto. Así:

- el worker de un bot no toma nunca una tarea de otro texto;
- la traza de cada respuesta dice qué texto la escribió;
- el gasto del día en pruebas se cuenta aparte;
- una conversación nunca mezcla dos textos: con otro texto se empieza una nueva (`409 trial_text_changed`).

Probar un texto no firma ni publica nada.

## Decisión 5 — Un gateway atiende solo sus cuentas

Varios bots cargados usan el mismo canal sobre una base, y hasta ahora dos gateways así se quitaban los mensajes. Un adaptador puede declarar sus cuentas
(`accountRefs`); el envío y la reanudación de entrantes piden solo esas. Los adaptadores de Meta y del chat web las
declaran. El de WhatsApp no, y sigue igual. Cada texto de prueba tiene su propia cuenta simulada. Esto mismo hace falta
antes de conectar una segunda cuenta real en un canal.

## Decisión 6 — Dónde puede correr

No arranca si la base conectada no es la que nombra `R4_TRIAL_DATABASE`, o si el servicio de cotizaciones y la mesa no
están en `R4_TRIAL_SIMULATED_ORIGIN`. Que la dirección sea local no prueba nada: los servicios reales escuchan en el mismo
servidor.

## Decisión 7 — Límites

Una credencial propia (`R4_TRIAL_TOKEN_SHA256`), nunca la de un operador; quién puede usarlo lo decide la consola. Un tope
diario propio (`R4_TRIAL_DAILY_SPEND_CAP_USD`, 2 dólares si no se indica otro). Mensajes de hasta 4.000 caracteres.

## Consecuencias

- Una base pequeña más en el servidor. Las conversaciones de prueba no aparecen en la lista de QA: se abren desde el Probador.
- La base guarda una definición por texto probado. Pesan poco y todavía no hay limpieza; borrar la base entera no pierde
  nada que no se pueda volver a probar.
- No incluye WhatsApp, ni cambiar tools, modelo o iniciativa desde la consola, ni firmar lo que se probó. Mientras tanto,
  un texto que convence se lleva a mano al repositorio o a las skills firmadas (ADR-085).

## Pruebas

`tests/integration/trial-chat.test.ts` (base real, modelo con guion): cada bot con su texto en un mismo proceso, un texto
cambiado y su conversación propia, un bot que responde y no se descarga, un reinicio en medio de una respuesta, el tope,
la credencial y el arranque en la base equivocada. `tests/integration/live-ops-hardening.test.ts`: la decisión 5.
