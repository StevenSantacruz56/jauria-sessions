# Jauría 1.4.2 · Historial local que no se llena en silencio

La versión 1.4.2 hace visible cuánto ocupa el historial local, avisa antes de que se llene y borra sola la salida guardada de las sesiones terminadas más antiguas. Además sigue las sesiones vivas desde el primer momento al conectar, corrige el vínculo de Pulso al continuar una conversación y muestra la CPU como porcentaje de todo el equipo. También corrige el texto encimado en el terminal, la pestaña que se quedaba cargando el historial completo y el aviso falso de CLI no instalado tras una actualización de Claude Code. La 1.4.1 se preparó pero no llegó a publicarse; todo lo suyo sale aquí. La interfaz es la de [1.4.0](RELEASE_1.4.0.md); el detalle completo está en el [CHANGELOG](../CHANGELOG.md).

## Por qué

El runner guarda la salida de las sesiones en un historial con dos límites: registros y tamaño. Al llegar a cualquiera de los dos dejaba de guardar salida nueva sin decirlo. Las sesiones seguían funcionando, pero al abrirlas después en Historial aparecían vacías, y una sola sesión antigua podía ocupar casi todo el espacio durante semanas.

## Qué cambia

- **Nivel de llenado visible** en Configuración → Acerca de y diagnóstico y en **Uso y recursos**, por ejemplo «Historial local: 96 % lleno (188.900 de 195.904 registros · 21,6 MiB de 128 MiB)». Cuenta el mayor de los dos porcentajes.
- **Avisos** al 80 %, al 95 % y cuando el runner ya no guarda salida, una vez por umbral, también si la app abre en esa situación.
- **Borrado automático**, activado por defecto y con su interruptor en **Configuración → Sesiones → Borrar automáticamente la salida guardada de sesiones terminadas**. Al llegar al 80 %, y al abrir, el runner borra la salida guardada de las sesiones terminadas más antiguas, una a una, hasta bajar del 60 %. Conserva el estado, la carpeta y los archivos de cada sesión, y nunca toca sesiones abiertas ni «Sin confirmar». La ventana avisa una vez: «Se liberó la salida guardada de N sesiones terminadas».
- **Liberar espacio…** para hacerlo a mano: lista las sesiones terminadas por lo que liberan, con un «Borrar salida…» por fila y la confirmación de macOS de siempre.
- **Tope por sesión rodante:** una sesión guarda como máximo 40.000 registros y 32 MiB. Al llegar a cualquiera de los dos, el runner descarta la salida guardada más antigua **de esa sesión** hasta quedar en ~75 % (30.000 registros / 24 MiB) y sigue guardando la nueva, como el scrollback de una terminal. Historial y «Reconstruir vista» muestran una línea al principio, «[Se descartó la salida más antigua de esta sesión para seguir guardando la nueva.]», y después lo conservado; no es un aviso ni un «Historial local parcial». Las demás sesiones no se tocan. En el peor caso medido (40.000 registros intercalados con otra sesión) el recorte de 10.000 tarda ~26 ms en release y ~86 ms en debug, lejos de los 2 s que el escritor del archivo tolera una base ocupada.
- **Historial:** una sesión terminada sin salida guardada lo dice en lugar de mostrarse vacía, y la lectura se reintenta sola si falla de forma transitoria.
- **Reconstruir vista** vuelve a pintar la salida que se conserva de una sesión abierta a la que le falta un tramo, sin enviar nada a la sesión.
- **Conexión:** al abrir la ventana ya no se reproduce todo el historial antes de leer las sesiones abiertas. En las pruebas, el primer fragmento vivo llega en 3 idas y vueltas al runner con 30 o con 3.000 registros de historial; antes hacían falta 50 con 3.000.
- **Pulso, corregido:** continuar una conversación o abrir una sesión nueva ligada a un proyecto podía terminar en «No se pudo vincular a …; hazlo desde Pulso», porque el identificador del vínculo superaba los 80 caracteres que Pulso admite.
- **Terminal, corregido:** el texto ya no se encima cuando dos lecturas del historial pintan la misma vista, y una sesión larga se pone al día por lotes (93.704 fragmentos: de ~430 s a 7 s) en lugar de dejar la pestaña cargando. «Reconstruir vista» ya no pierde su aviso por una lectura que llega tarde.
- **Nueva sesión, corregido:** justo después de que Claude Code se actualiza solo, la ventana podía decir «Claude Code no está instalado» porque `--version` tardaba más de 3 s. Ahora reintenta con 15 s y, si sigue sin respuesta, muestra «CLI sin verificar» y deja abrir la sesión.
- **Uso y recursos:** la CPU se muestra como porcentaje de todo el equipo. En un Mac de 10 núcleos, lo que antes se leía «CPU 125 %» ahora es «12,5 %».

No hay capturas nuevas: las de la documentación siguen siendo las de 1.4.0.

## Compatibilidad y actualización

Sigue [la guía de instalación](INSTALLATION.md#actualizar-una-instalación-existente): termina de forma controlada las sesiones administradas por Jauría, reemplaza la app y usa **Reiniciar runner…** si Configuración → Acerca de y diagnóstico indica un runner anterior. Cerrar la ventana no termina el runner ni sus sesiones.

- **Perfil:** el esquema sigue en `user_version` 5 y `app-settings.json` no cambia. Desactivar el borrado automático deja un archivo marcador en el perfil.
- **Al abrir por primera vez con un historial por encima del 80 %**, el runner 1.4.2 borra salida guardada de sesiones terminadas sin preguntar, porque el borrado automático viene activado también en perfiles existentes. Si quieres conservarla, respalda antes el perfil.
- **App 1.4.2 con un runner 1.4.0 o 1.3.x que sigue vivo:** funciona como antes. El interruptor aparece deshabilitado («No disponible con este runner»), el diálogo de espacio cuenta leyendo el historial por páginas y la conexión reproduce el historial completo. Lo nuevo llega al reiniciar el runner (`sessionEventsVersion`, `historyUsageVersion` e `historyAutoPurgeVersion`); hasta entonces el tope por sesión sigue siendo el anterior, que deja de guardar la sesión que llega a él.
- **Vuelta atrás a 1.4.0 o 1.3.3:** esos runners abren el perfil y leen los tramos borrados, que usan el mismo marcador que el borrado manual; no borran nada por su cuenta. Para el borrado automático esto sale de leer su código. Para el tope rodante se comprobó además con el binario de 1.4.0: abre un perfil con marcadores `session_rolling_history_trim`, su historial global sigue sin huecos y su «Borrar salida…» funciona; 1.3.3 solo se revisó leyendo código. Una app 1.4.0 lee esos marcadores como un borrado («[Historial eliminado explícitamente…]») y el salto al primer cuadro conservado como un hueco: muestra la salida conservada con «Vista desincronizada», y una sesión terminada así como «Historial incompleto · No se pudo conservar toda la salida». Degrada sin romperse.
- El archivo `runner.sqlite` no encoge al liberar espacio: el espacio se reutiliza.

## Verificación de la entrega

Resultados de `python3 scripts/build-macos.py` completo sobre el commit `c46a691` de la rama `feat/1.4.1` (11 de diciembre de 2026, Mac Apple Silicon). Solo estos resultados validan el paquete.

| Batería | Resultado sobre `c46a691` |
| --- | --- |
| Python (`tests/`) | 24 pasadas |
| Escritorio, unidad (`node --test tests/*.test.ts`) | 230 pasadas, 0 fallidas, 9 salteadas |
| Navegador (`tests/browser/*.test.ts`, Chrome y WebKit) | 375 pasadas, 0 fallidas, 0 salteadas |
| `pulso-panel` (Chrome y WebKit) | 185 pasadas, 0 fallidas |
| Configuración y permisos (`settings-panel`, `agent-permissions`) | 68 pasadas, 0 fallidas |
| `attention-consistency` (Chrome + WebKit) | 9 + 9 pasadas |
| `terminal-stream` (Chrome + WebKit) | 22 + 22 pasadas |
| Runner (`cargo test --locked` y suites RPC del script, incluida `history_auto_purge_rpc`) | 436 pasadas, 0 fallidas, 9 salteadas |
| Puente nativo (`desktop/src-tauri`, `cargo test --locked`) | 56 pasadas, 0 fallidas, 1 salteada |

Las salteadas de la batería de unidad son las que solo corren dentro de las suites de navegador, donde sí se ejecutan. Las del runner son mediciones (latencias, ráfaga del PTY, escalas de Pulso, duración del borrado automático y del recorte rodante) y la comprobación de vuelta atrás, que necesita el binario de la versión anterior. La del puente es la verificación manual de atribución de procesos.

El build produjo el bundle `Jauria.app` 1.4.2 sin firma, empaquetado el mismo día con `scripts/package-macos.py`: `Jauria_1.4.2_aarch64_unsigned.dmg` (imagen UDZO verificada con `hdiutil verify`), SHA-256 `0c86a6ff8a06f501f60776a16d57959cd48b3c7495489b563263fc21aa210036`, con su `SHA256SUMS` y su recibo JSON. Los commits posteriores a `c46a691` hasta la etiqueta solo tocan documentación. Un primer paquete del 4 de diciembre (`3231634`) no se publicó: el CI encontró después el defecto de «Reconstruir vista» corregido en `b052a2c`.

**Comprobado en la app instalada (builds anteriores de esta rama, 2, 3 y 11 de diciembre):** la vista que se pone al día por lotes (la pestaña del proyecto Danke dejó de quedarse cargando), el texto ya no encimado y, con el build `3231634` (sin el arreglo de «Reconstruir vista»), abrir y continuar sesiones de Claude Code desde Jauría. **Sin comprobar en la app instalada:** el build `c46a691` en sí, el aviso «CLI sin verificar» tras una actualización real de Claude Code, el tope rodante al recortar una sesión real, el interruptor de Configuración → Sesiones, el aviso «Se liberó…», el vínculo de Pulso al continuar una conversación y la nota de una sesión sin salida guardada. Siguen también sin comprobar los cuatro puntos que dejó abiertos [1.4.0](RELEASE_1.4.0.md#verificación-de-la-entrega).

**Revisión.** El borrado automático tuvo cuatro rondas de revisión con Codex y el tope rodante tres; en ambos casos las primeras encontraron fallos que se corrigieron y la última lo dio por instalable con los límites de abajo. Fueron revisiones de código y de comportamiento; **no fue una auditoría integral de seguridad**.

## Límites conocidos

- **Tope rodante:** lo descartado no vuelve, y un programa a pantalla completa puede verse mal al reconstruir hasta que se redibuja. Con la salida intercalada con otra sesión cada registro descartado deja un marcador (una fila física de pocos bytes que no cuenta en el presupuesto; sin intercalar, los recortes sucesivos se funden en uno). Para que no crezcan sin límite hay una **cota de 100.000 marcadores por sesión** (≈ 8 MiB; con intercalado total a un registro por segundo, alrededor de un día después del primer recorte, que llega tras ~11 h): al alcanzarla esa sesión deja de guardar salida como antes de este cambio («Límite de guardado local»), y una sesión nueva empieza de cero. Contarlos dentro de la transacción del recorte cuesta ~2 ms en release (~5,6 ms en debug) con 100.000 marcadores. La ventana lee esos marcadores como uno solo (`session_events`), pero una app 1.4.0 que reproduce el historial global los recorre todos. El checkpoint guardado recoge `retainedFromFrame` en el siguiente punto de vida de la sesión; si el runner cae antes, al reabrir se deduce del archivo. Las conversaciones estructuradas de Codex conservan su propio tope de 40.000 registros sin cambios.
- **Sesiones terminadas de más de 40.000 tramos de salida:** el borrado automático las deja para cuando no haya sesiones abiertas. La comprobación de que no hay ninguna se hace antes de tomar el bloqueo de escritura, así que una sesión de Codex que arranque justo en ese intervalo puede coincidir con un borrado largo y perder salida sin guardar. El tope de 40.000 registros por sesión impide que 1.4.2 cree sesiones así; solo las tienen perfiles con sesiones anteriores.
- **Fin de un turno de Codex:** si el borrado automático despierta justo cuando Codex termina, puede seguir contándolo como abierto y aplazar una de esas sesiones grandes hasta la siguiente comprobación, como mucho 5 minutos después.
- **Con sesiones abiertas todo el tiempo y solo sesiones grandes por borrar**, el historial puede seguir lleno. El indicador de uso lo muestra y «Liberar espacio…» lo resuelve a mano.
- **Una ráfaga que llene el 20 % restante** antes de que termine la limpieza sigue sin guardarse.
- **Lo que no se guardó no vuelve.** Las sesiones que corrieron con el historial lleno siguen sin salida; ahora la vista lo dice.
- **Codex en modo conversación** sigue necesitando espacio en el historial para mostrarse; con el historial lleno su conexión se interrumpe.
- **La salida pequeña e intermitente se agrupa hasta 1 s** antes de guardarse (antes 250 ms); una caída del runner puede dejar sin guardar hasta 1 s de salida.
- **DMG sin firma Developer ID ni notarización.** macOS puede impedir su apertura; no desactives Gatekeeper ni elimines la cuarentena. Consulta [instalación](INSTALLATION.md).
- **Dependabot:** sigue la alerta por GLib 0.18.5, igual que en 1.4.0; no entra en el binario de macOS. Detalle en [DEPENDENCIES.md](DEPENDENCIES.md).
- Los demás límites de [1.4.0](RELEASE_1.4.0.md#límites-conocidos) siguen vigentes. Solo macOS Apple Silicon.
