# Jauría 2.0.0 · Sesiones hijas de Codex y bandeja de decisiones

> **Borrador.** Actualiza juntos la app y el runner a 2.0.0. Al abrir una base anterior, el runner crea un respaldo antes de migrarla al esquema v9 de SQLite.

Una sesión de Codex puede repartir trabajo entre sesiones hijas con tu autorización. Desde la barra lateral puedes seguir cada cola, abrir una hija y revisar sus resultados. La campana reúne las decisiones que requieren tu intervención. El detalle completo está en el [CHANGELOG](../CHANGELOG.md).

## Por qué

- Una sesión puede terminar un turno, seguir abierta y volver a trabajar antes de que veas el aviso. Para decidir dónde intervenir necesitas distinguir el fin del turno, el cierre del proceso y los permisos pendientes.
- Al repartir trabajo conviene saber qué sesión lo recibió y qué quedó sin confirmar. Reenviar una instrucción cuya entrega es incierta podría duplicar el trabajo.

## Qué cambia

- **Lanzar sesiones hijas.** En Nueva sesión, elige Codex y «Abrir Codex para orquestar». Cuando esté listo, autoriza el lanzamiento desde el menú de la sesión. Confirma el proveedor, la carpeta y la cuota. Las hijas solo pueden abrirse en esa carpeta o sus subcarpetas. No pueden lanzar otras sesiones ni reciben acceso automático a Pulso.
- **Mensajes y resultados.** Cada hija admite hasta 16 instrucciones en cola y puede declarar un resultado por turno. Los permisos pendientes detienen la cola hasta que intervengas. Cada mensaje o resultado admite hasta 8 KiB y su contenido caduca a las 24 horas. La barra lateral permite cancelar mensajes pendientes y revisar los resultados como texto no confiable.
- **Cierre y revocación.** Al cerrar la sesión padre, las hijas se conservan. Tanto el cierre como la revocación suspenden las entregas. Las operaciones inciertas siguen visibles tras reiniciar y no se reenvían automáticamente.
- **Bandeja de decisiones.** La campana separa los avisos por causa y sesión. ⌘⇧J y la paleta recorren los pendientes, incluidos los permisos, las operaciones inciertas y los resultados retenidos por posible secreto. En Dividir se enfoca el panel correspondiente. Navegar no marca el aviso como visto ni envía texto al agente.
- **Recuperación.** Interrumpidas e Historial muestran el proveedor, la carpeta, la causa de cierre y si puedes continuar la conversación. «Ver extracto local» muestra hasta 12 líneas y 1200 caracteres de la salida disponible.
- **Claude Code.** Si Jauría no puede confirmar la confianza de la carpeta, muestra un aviso y permite iniciar la sesión.

## Compatibilidad y migración

Sigue [la guía de instalación](INSTALLATION.md#actualizar-una-instalación-existente). Reinicia el runner y comprueba en Configuración que tanto la app como el runner indiquen 2.0.0. Cerrar la ventana deja el runner en ejecución.

- **Respaldo automático.** Antes de migrar una base existente, el runner crea `.storage-backup-…/before-migration.sqlite` junto a la base. Si falla el respaldo, la migración se detiene. El esquema v8 incorpora mensajes y resultados. El paso siguiente, v9, registra la revisión de resultados por hija.
- **Capacidades nuevas.** El runner anuncia la versión 1 de `orchestrationVersion`, `orchestrationLaunchVersion`, `orchestrationMessagingVersion` y `orchestrationUiVersion`. La app usa `orchestrationRevision` para detectar cambios.
- **Runner anterior.** Sin soporte de orquestación se ocultan las acciones de autorización y lanzamiento. El panel de hijas requiere las cuatro capacidades. Si el runner no admite continuar una conversación, puedes empezar de nuevo sin reenviar el texto anterior.
- **Autorización.** Al reiniciar el runner o cambiar el proceso debes volver a confirmar la autorización. Tras revocarla, reconecta Codex o abre otra sesión antes de autorizar de nuevo.

## Riesgos conocidos

- **Token del runner.** El archivo del token general se crea con permisos `0600`. Otros procesos del mismo usuario pueden leerlo. Sigue pendiente decidir cómo aislar esa credencial.

## Verificación de la entrega

Queda pendiente medir CPU y RAM en reposo tras instalar la app. El [presupuesto de rendimiento](../scripts/performance-budget.md) compara con 1.4.4 en el mismo Mac, con 12 sesiones, 8 de ellas vivas. También contempla el tiempo de cambio de sesión, la latencia de los avisos y los contextos WebGL activos.
