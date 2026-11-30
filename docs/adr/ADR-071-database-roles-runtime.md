# ADR-071 — Roles de base de datos: los procesos de R4 dejan el superusuario (S-1, S-2)

- **Identificador:** `R4-SEC-DB-01`
- **Estado:** **Propuesto.** Cierra las brechas S-1 y S-2 de ADR-049 («Brechas de seguridad previas al despliegue productivo»). Construirlo y aplicarlo en producción necesitan autorización del owner.
- **Fecha:** 2026-11-30
- **Mandato:** owner, 2026-11-30: «dale con el 1 y el 2» (el 2 = diseñar S-1 y S-2 antes de lanzar el chat web en pesaschile.cl).
- **Autoridad superior:** AGENTS.md (escrituras gobernadas; el estado durable sobrevive); ADR-049 (S-1, S-2); ADR-050 (escrituras de operador en `r4-api`).

## Contexto

- **Hoy todos los procesos usan el superusuario.** `R4_DATABASE_URL` es una sola variable. Los procesos la leen de tres archivos del host, todos con el rol `r4_production`, dueño y superusuario de la base:
  - `~/.config/r4/production.env`: gateway de WhatsApp, worker del carril, scheduler, curador, gateways y workers de Meta, y las CLI de operador (`production:sales:control`, `graph:*`).
  - `~/.config/r4/r4-api.env`: `r4-api`.
  - `~/.config/r4-web-qa/prod-db.sh`: gateway y workers del chat web.
- **Por qué importa.** Un superusuario puede borrar tablas, crear roles, leer archivos del servidor y correr programas (`COPY … FROM PROGRAM`). También puede saltarse los triggers que hacen inmutable el registro de R4 (`ALTER TABLE … DISABLE TRIGGER`, `session_replication_role`, `TRUNCATE`). Basta una falla en `r4-api` o en un webhook para que el alcance sea la base entera y el contenedor.
- **Lo que hacen los procesos en la base** (leído en el código, no en la base viva):

| Qué | Dónde | Necesita |
| --- | --- | --- |
| Leer y escribir filas (tareas, ejecuciones, mensajes, artefactos, cotizaciones) | Esquemas `public`, `sales`, `graph`, `identity_verification` | `SELECT`, `INSERT`, `UPDATE` |
| Borrar filas | `session_transcripts` (purga, ADR-069), `worker_presence`, `identity_verification.*` | `DELETE` |
| Locks de coordinación | `pg_advisory_lock` y `pg_advisory_xact_lock`, `set_config('lock_timeout', …)` | Nada especial |
| Ver si el esquema está al día | `r4_schema_migrations` y la tabla de migraciones de `sales` | `SELECT` |
| Crear o cambiar tablas | Solo `db:migrate` y `sales:migrate`, desde `deploy.sh` | Dueño de los objetos |

- **Nada de lo que corre en producción necesita superusuario.** Ningún proceso hace DDL, `TRUNCATE`, `COPY` ni lee `pg_stat_activity` de otros. La única excepción es el canario de identidad, que corre sobre su propia base y queda fuera de alcance.
- **`r4-api` escribe casi lo mismo que los demás.** Tareas, entradas, derivaciones, reconciliación, incidentes, aprendizaje, artefactos, borradores, controles y mensajes de operador (ADR-050). Separar sus permisos tabla por tabla hoy no reduce mucho lo que podría hacer, y sí agrega la falla más probable: una tabla olvidada.

## Decisión (propuesta)

### D1 — Tres roles, sin superusuario en ningún proceso

| Rol | Inicia sesión | Lo usa | Puede |
| --- | --- | --- | --- |
| `r4_production` (ya existe) | Sí | Solo `deploy.sh` y `rollback.sh` (migraciones, respaldos), y emergencias | Todo, como hoy. Deja de estar en los archivos de los procesos |
| `r4_runtime` (nuevo, grupo) | No | Nadie directamente | `USAGE` en los cuatro esquemas; `SELECT`, `INSERT`, `UPDATE` y `DELETE` en sus tablas; `USAGE` y `SELECT` en sus secuencias. **Sin** `TRUNCATE`, `CREATE`, `TRIGGER` ni `REFERENCES`, y sin crear roles |
| `r4_api` (nuevo) | Sí, miembro de `r4_runtime` | `r4-api` | Lo de `r4_runtime` |
| `r4_service` (nuevo) | Sí, miembro de `r4_runtime` | Gateways, workers, scheduler, curador y CLI de operador | Lo de `r4_runtime` |

- **Por qué dos roles con sesión si pueden lo mismo.** `r4-api` es el único que recibe pedidos desde la consola. Con su propia clave, si se filtra se cambia o se revoca solo la de `r4-api`, sin detener WhatsApp. Ya se distingue quién es quién por `application_name`.
- **Lo que se gana igual con permisos amplios de filas.** Sin DDL, sin roles, sin archivos ni programas del servidor, y los triggers de solo-agregar dejan de poder saltarse: sin superusuario ni dueño, `TRUNCATE` y `DISABLE TRIGGER` no están disponibles.
- **Más adelante, si hace falta:** acotar `r4_api` a las tablas de sus rutas, como pedía S-1. Se hace cuando una revisión lo justifique, partiendo del registro de 42501 de este rol.
- **`r4_console_reader`** (ADR-049 D6, solo lectura) quedó sin uso cuando `r4-api` empezó a escribir. Se revisa en vivo y se borra si nadie lo usa.

### D2 — Los permisos se aplican en cada despliegue

- **Un archivo idempotente,** `ops/db/runtime-grants.sql`, crea `r4_runtime` si falta. Da los permisos de D1 sobre todas las tablas y secuencias existentes de los cuatro esquemas, y fija `ALTER DEFAULT PRIVILEGES FOR ROLE r4_production` para las nuevas.
- **`deploy.sh` lo corre justo después de las migraciones** (paso 4) y antes de arrancar los procesos. Así, una tabla o un esquema nuevo de una migración siempre llega con permisos. Un esquema nuevo se agrega a la lista del archivo en la misma PR que lo crea.
- **Verificación en `deploy.sh`:** cero tablas de esos esquemas sin `SELECT` para `r4_runtime`, con `has_table_privilege`. Si falla, el despliegue se detiene antes de arrancar los procesos.

### D3 — Las migraciones siguen con el dueño

- **Nueva variable:** `deploy.sh` y `rollback.sh` usan `R4_OWNER_DATABASE_URL` (rol `r4_production`) para `db:migrate`, `sales:migrate`, los respaldos y los permisos.
- **El resto queda con el rol de servicio:** el `envrun` que llama a `production:sales:control` y a `bootstrap` usa `R4_DATABASE_URL`.
- **Mientras la variable no exista,** usan `R4_DATABASE_URL` como hoy. Así el cambio de código se puede desplegar antes de crear los roles.
- **Comprobación previa:** `deploy.sh` revisa que esa conexión sea del dueño (`current_user = 'r4_production'`). Si no lo es, se detiene antes de parar cualquier proceso.

### D4 — Dónde quedan las claves

Solo nombres de archivos y de variables. Todos con permisos `600`:

| Archivo | Variable | Rol |
| --- | --- | --- |
| `~/.config/r4/secrets/db-owner.env` (nuevo) | `R4_OWNER_DATABASE_URL` | `r4_production` |
| `~/.config/r4/production.env` | `R4_DATABASE_URL` | `r4_service` |
| `~/.config/r4-web-qa/prod-db.sh` | `R4_DATABASE_URL` | `r4_service` |
| `~/.config/r4/r4-api.env` | `R4_DATABASE_URL` | `r4_api` |

Las claves nuevas se generan en el host (`openssl rand -hex 24`), como hace `ops/r4-console-reader/install.sh`, y nunca se imprimen. Los respaldos de `deploy.sh` ya copian `~/.config/r4/*.env` y `secrets/`.

### D5 — Puesta en marcha, un proceso a la vez

1. **Código.** PR con `ops/db/runtime-grants.sql` y el cambio a `deploy.sh` y `rollback.sh` (D2, D3). Va en un despliegue normal y no cambia nada mientras `R4_OWNER_DATABASE_URL` no exista.
2. **Ensayo** sobre una copia. Se restaura el último `r4_production.dump` de un despliegue en un contenedor desechable, se crean los roles y se corren los permisos. Con la URL de `r4_service`:
   - `production:sales:plan`, que lee el interruptor y la agenda;
   - `r4-api` contra la copia, con `/ready`, lecturas de la consola y una escritura de operador;
   - una consulta que liste las tablas sin permiso para `r4_runtime` (debe dar cero).

   No se arrancan gateways ni workers contra la copia: podrían tomar tareas pendientes y responder a clientes reales. Esos se prueban en el paso 4, uno por uno. Si aparece cualquier 42501, se corrige el archivo de permisos y se repite.
3. **Producción, sin tocar procesos.** Se crean `r4_api` y `r4_service`, se corren los permisos y se escribe `db-owner.env`.
4. **Cambio de URL, uno por uno.** Para cada proceso: respaldo de su archivo, cambio de `R4_DATABASE_URL`, `pm2 restart` y 10 minutos de observación. Se mira que el proceso siga en línea, que no aparezca `permission denied` ni `42501` en `pm2 logs` y que los incidentes no suban. El orden va del menos al más sensible:
   1. curador;
   2. scheduler;
   3. `r4-api`, probando una escritura de la consola;
   4. gateway y 3 workers del chat web, con un mensaje real;
   5. gateway de WhatsApp;
   6. worker del carril, con un mensaje real;
   7. Meta, si está encendido.
5. **Una semana después** sin errores de permisos: se cambia la clave de `r4_production`, que queda solo en `db-owner.env`.

- **Vuelta atrás:** se restaura el archivo respaldado del proceso y se reinicia. `r4_production` no se toca hasta el paso 5, así que la URL vieja sigue funcionando. Los roles nuevos pueden quedar creados sin efecto.
- **Cómo se ve una falla:** `permission denied for table …` (SQLSTATE 42501) en `pm2 logs`.
  - En un worker es un turno fallido y aparecen los incidentes `run_failed` o `platform_handoff`.
  - En un gateway, el webhook responde 500 (WhatsApp y Meta reintentan) y aparece `inbound_problem`.
  - En `r4-api`, la consola muestra el error de la ruta.

## Riesgos principales

1. **Migrar con el rol de servicio.** Si `deploy.sh` usara `R4_DATABASE_URL` después del cambio, las migraciones fallarían con los procesos ya detenidos. Lo cubren D3 (variable aparte y comprobación previa) y el orden de D5: el código va antes que el cambio de URL.
2. **Una tabla nueva sin permisos.** Una migración futura crea una tabla o un esquema y un proceso no puede usarla. Lo cubren D2 (los permisos y su verificación en cada despliegue) y los privilegios por defecto.
3. **Un uso de superusuario que no vio esta revisión.** Algo fuera del código leído: un script del host o una función de extensión. Lo acotan el ensayo (D5.2) y el cambio por proceso, con vuelta atrás inmediata.

## Fuera de alcance

- **S-3,** la llave de órdenes de PrestaShop: sigue en ADR-049.
- **La base de la app de ventas** (desk) y las de Quote y Checkout.
- **El canario de identidad,** que tiene su propia base.
- **Acotar `r4_api` por tabla:** queda para una revisión posterior (D1).

## Pendiente y NOT_RUN

- **Comprobaciones de solo lectura en la base viva**, antes de implementar:
  - roles y miembros actuales (`pg_roles`, `pg_auth_members`);
  - dueño de cada esquema, tabla y secuencia (todo debería ser de `r4_production`);
  - autenticación de conexiones TCP en `pg_hba.conf` (debe aceptar `scram-sha-256` para los roles nuevos);
  - versión de PostgreSQL;
  - si `r4_console_reader` tiene conexiones;
  - qué otros scripts del host usan `R4_DATABASE_URL`: `ops/r4-identity-rotation/*` y `ops/r4-provider-budget/check.mjs` leen `production.env`; con `r4_service` siguen funcionando si solo hacen DML.
- **NOT_RUN:** la implementación, el ensayo sobre la copia y el cambio en producción.

## Aplicado (2026-11-30, owner: «puedes hacer todos los cambios»)

- **Roles creados:** `r4_runtime` (grupo), `r4_api` y `r4_service`, con `ops/db/runtime-roles.sh create`. Las claves están en
  `~/.config/r4/secrets/db-runtime.env` y la URL del dueño en `secrets/db-owner.env`, ambos `600`.
- **Ajuste a D5:** `production.env` **conserva la URL del dueño**. Una prueba mostró que hasta un `db:migrate` sin cambios
  falla con el rol de servicio («permission denied for schema public»). Un `deploy.sh` anterior a #209, o una vuelta atrás a
  un SHA viejo, migraría con `production.env` y fallaría con los procesos ya detenidos. Por eso la llave de servicio no va en
  el archivo compartido: va en el arranque de cada proceso que corre todo el día.
  - `run-gateway.sh`, `run-worker-lane.sh`, `run-worker.sh`, `run-graph-curator-worker.sh` y
    `~/.config/r4-web-qa/prod-db.sh` (gateway y 3 workers del chat web) toman `R4_SERVICE_DATABASE_URL` de
    `db-runtime.env` si existe.
  - `r4-scheduler` (pm2 `npm run start:scheduler`) quedó con esa URL en su entorno guardado (`pm2 restart --update-env` y
    `pm2 save`).
  - `r4-api.env` pasó a `r4_api`.
- **Quedan con el dueño, a propósito:** los despliegues y las CLI de operador en el host (`production:sales:control`,
  `bootstrap`, `graph:*`, que la consola lanza como operaciones). Son acciones de un operador en el servidor, no procesos
  expuestos.
- **Verificado:** cada proceso reinició en línea y sin `permission denied`. `pg_stat_activity` mostró solo `r4_api` y
  `r4_service` en los procesos; `r4_production` solo en la consulta de revisión. Los health/ready de WhatsApp, el chat web y
  `r4-api` respondieron 200, y hubo 10 minutos de observación.
- **Vuelta atrás:** el respaldo `*.bak-roles-*` junto a cada script o archivo, más `pm2 restart`. Para el scheduler,
  `pm2 restart r4-scheduler --update-env` con `production.env` cargado. Respaldo de roles y env en
  `~/backups/r4-production/pre-roles-20261130T203713Z`.
- **Pendiente:** cambiar la clave de `r4_production` en una semana sin errores (D5.5). También revisar las bases de la app
  de ventas, Cotizaciones y Checkout.
