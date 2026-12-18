# Jauría 1.4.4 · Sesiones claras, avisos ordenados e historial que abre en lo último

> **Borrador.** La 1.4.3 no se publica por separado: sus cambios y los de 1.4.4 salen juntos en esta entrega. El contrato del runner incluye causa del apagado, `runnerCommit`, `session_tail_start` y retención B1/B2.

La versión 1.4.4 aclara cómo terminó cada sesión, lleva a Interrumpidas las sesiones que cortó un apagado o una reinstalación del runner, muestra la versión y el commit de la app y del runner, y abre el historial de una sesión cerrada en su última pantalla. Además, mantiene el orden de los avisos en la campana, señala solicitudes vistas que siguen pendientes, identifica la sesión que reserva una carpeta y permite saltar a la siguiente sesión que necesita atención. La interfaz es la de [1.4.0](RELEASE_1.4.0.md); el detalle completo está en el [CHANGELOG](../CHANGELOG.md).

## Por qué

- Terminar una sesión y apagar el runner dejaban el mismo estado, «Terminada», mientras que «Interrumpida» incluía Liberar plaza, que es una acción de la persona. Al reinstalar la 1.4.2 se cortaron 6 sesiones de Claude Code que quedaron en Terminadas y con un aviso «terminó» cada una.
- La versión solo aparecía al final de Configuración y sin commit: dos compilaciones de la misma versión no se distinguían.
- Al abrir una sesión cerrada larga, el terminal mostraba toda su salida guardada pasando desde el principio hasta llegar al final.

## Qué cambia

- **Campana estable.** Mientras está abierta, cada aviso se actualiza en su lugar y los nuevos se añaden al final. Al reabrirla se aplica la prioridad actual. Las aprobaciones y preguntas de Codex ya vistas siguen marcadas «Vista, sigue pendiente» mientras esperan respuesta.
- **Estado del agente.** «Sin señal del proveedor» distingue la falta de información de «En espera».
- **Carpeta reservada.** Nueva sesión muestra el nombre de la sesión que ocupa la carpeta y ofrece «Ir a la sesión». Con un runner anterior explica el bloqueo sin identificarla.
- **Siguiente sesión que me necesita.** ⌘⇧J y la paleta recorren las sesiones por prioridad de aviso; en Dividir enfocan el panel donde ya se ve la sesión. Si no hay pendientes, aparece un aviso breve.
- **Interrumpidas y Terminadas.** Liberar plaza pasa a Terminadas («Se liberó la plaza»). Un fallo antes de iniciar el proceso dice «No se inició». La cabecera de Historial dice la causa: código de salida, señal, Terminar o apagado del runner, plaza liberada, caída o generación anterior.
- **Apagado del runner.** Con el runner 1.4.4, una sesión de terminal, Claude Code, Codex en terminal o Codex en modo conversación que cortó el apagado queda en Interrumpidas, con «Continuar conversación» (Claude Code con identidad registrada, Codex en modo conversación con turnos) o «Empezar de nuevo aquí» (el resto), y el texto «Interrumpida por apagado del runner (al reiniciar o actualizar Jauría)», sin aviso en la campana.
- **Textos y colores.** «Turno terminado» sustituye a «Terminaron» en la vista por estado. Una Interrumpida lleva un anillo ámbar y una plaza liberada un anillo gris a medio llenar.
- **Versión.** Arriba en Configuración: «Jauría 1.4.4 · commit abc1234» y «Runner 1.4.4 · commit abc1234», con aviso si no coinciden. También en el logo (al pasar el puntero) y como «v1.4.4» en la barra de estado. El diagnóstico incluye la versión y el commit de la app.
- **Historial en lo último.** Una capa «Cargando historial… N %» tapa el terminal mientras se reproduce su salida guardada; al terminar se ve la última línea de una vez. A los 3 s aparece «Mostrar ahora». La ventana espera al terminal una vez por página de 256 registros y no una por registro: la cola de 4 MiB de una sesión de Claude Code (1.000–3.500 registros) pasa de 5–30 s a menos de 1 s, también con varias abiertas a la vez. El porcentaje cuenta los bytes de la propia sesión.
- **Si la sesión termina mientras se recupera un tramo de salida**, aparece «Cargando historial…» y el terminal recibe las páginas restantes por lotes, sin volver al principio.
- **Solo la cola.** Con un runner que ofrece `session_tail_start`, una sesión cerrada reproduce sus últimos 4 MiB con la línea «[Salida anterior omitida: N MiB · Cargar todo]»; «Cargar todo» pinta el resto.
- **Retención del runner.** El borrado automático vuelve a comprobar las sesiones abiertas con el bloqueo tomado (B1) y el fin de un turno de Codex ya no aplaza hasta 5 minutos el borrado de una sesión grande (B2).
- **Lectura del historial más robusta.** Una página vacía que dice que hay más es un error, no un bucle. Solo se reintentan los fallos pasajeros del puente; `Unknown session` falla a la primera.
- **Codex y la base local.** Terminar o apagar una sesión de Codex, o enviarle un mensaje, ya no falla con «database is locked» cuando coincide con el guardado de avisos o de historial: la escritura espera su turno en lugar de rendirse.
- **Tablas continuas en el terminal.** Los terminales a la vista se dibujan con WebGL (`@xterm/addon-webgl` 0.18.0): los caracteres de caja de las tablas de Claude Code empalman entre filas y los cruces ┼/┤ ya no se quiebran. Solo los terminales a la vista tienen contexto WebGL (como mucho 2 a la vez); si WebGL falla o se pierde, el terminal vuelve al dibujo de antes sin perder la salida. Configuración → Apariencia → «Dibujo del terminal» permite elegir «Compatible (DOM)» sin recompilar.
- Al volver al modo compatible se reajustan las columnas de los paneles visibles para evitar recortar el margen derecho. Configuración anuncia el modo que está dibujando el terminal cuando WebGL falla.
- **«Abrir sesión» no pierde el clic.** Un repintado mientras se pulsaba el botón (o el nombre de una herramienta) reescribía su texto y WebKit descartaba el clic; ahora esos textos solo se escriben al cambiar. Lo mismo vale para los contadores de los filtros, la barra de estado, «Activar avisos de macOS…», «Actualizar» en Uso y recursos y «Cancelar turno» de Codex.
- **Ocultar una pestaña.** Cada pestaña de la barra superior lleva un «×» (al pasar el puntero, en la actual y con teclado) que la quita de la barra sin cortar la sesión: sigue corriendo y sigue en la barra lateral. Si estaba en pantalla, el panel pasa a la pestaña vecina o al estado vacío; la vecina que entra se trata como una selección normal (sus avisos pueden quedar vistos y su terminal se reajusta al panel), mientras que a la sesión ocultada no se le envía nada. Vuelve al elegir la sesión (barra lateral, avisos, paleta, Pulso, selector del panel) o cuando pasa a «Necesitan tu acción». Lo oculto se recuerda por perfil entre reinicios de la ventana y se olvidan las sesiones que el runner ya no tiene. No hay ⌘W: es «Cerrar ventana» en macOS.

## Compatibilidad y actualización

Sigue [la guía de instalación](INSTALLATION.md#actualizar-una-instalación-existente). Cerrar la ventana no termina el runner ni sus sesiones.

- **Perfil:** el esquema sigue en `user_version` 5. No hay migración: las sesiones `stopped` anteriores siguen en Terminadas, porque no hay forma fiable de saber cuáles cortó un apagado. Se pueden continuar desde Historial.
- **App 1.4.4 con un runner anterior vivo:** sin `detail.cause`, sin `runnerCommit` («commit no informado») y sin `session_tail_start` (se reproduce todo el historial). El apagado de ese runner sigue dejando las sesiones como Terminadas. Tampoco identifica la sesión que reserva una carpeta. Lo nuevo llega al reiniciar el runner.
- **App anterior con el runner 1.4.4:** una 1.4.x ya muestra `interrupted` en Interrumpidas con «Continuar» e ignora `detail.cause` (texto genérico de reinicio).
- **Liberar plaza** en una app 1.4.4 aparece en Terminadas; en una 1.4.2 sobre el mismo perfil, en Interrumpidas.

## Verificación de la entrega

Los resultados del build completo, el DMG, `SHA256SUMS` y el recibo van en la página de la release `v1.4.4`. Pendiente de comprobar en la app instalada (apagado del runner con una sesión viva → Interrumpidas con «Continuar conversación»; versión y commit en Configuración; historial de una sesión larga que abre en lo último; orden de la campana y navegación con ⌘⇧J).

## Límites conocidos

- **Una campana abierta conserva el orden de llegada:** la prioridad actual se refleja al cerrarla y volverla a abrir.
- **«Vista, sigue pendiente» depende de la confirmación de Codex** de que la aprobación o pregunta aún espera respuesta; verla no equivale a responderla.
- **Con un runner anterior**, Nueva sesión no puede identificar quién reserva la carpeta.
- **El salto con ⌘⇧J** solo recorre sesiones con avisos pendientes; si no los hay, muestra un aviso breve.
- **La causa de un `stopped` antiguo no se recupera:** la cabecera dice «Se detuvo desde Jauría (Terminar o apagado del runner)».
- **Reproducir solo la cola** puede empezar a mitad de una secuencia de pantalla: los colores o la posición de las primeras líneas pueden verse mal hasta que el programa vuelva a dibujar. «Cargar todo» pinta desde el principio.
- **La capa de carga no acelera la reproducción completa:** con un runner sin `session_tail_start`, una sesión de 26 MiB tarda lo mismo que en 1.4.2, solo que tapada.
- **El porcentaje**, con un runner sin `session_tail_start` o tras «Cargar todo», se calcula sobre la secuencia global del historial, así que avanza a saltos cuando la sesión está intercalada con otras.
- **La línea «[Salida anterior omitida…]»** puede desaparecer del terminal cuando la cola empieza dentro de un programa a pantalla completa (Claude Code redibuja la pantalla encima). La cabecera de Historial sigue diciendo lo omitido y ofrece «Cargar todo».
- **Tamaño del terminal tras un reajuste que no pidió la ventana:** si el runner aplica un tamaño de otro origen a una sesión viva, la ventana puede quedar con su ancho y el proceso con el otro hasta el siguiente cambio de tamaño. Viene de 1.4.2 y con una sola ventana es raro.
- **Una sesión oculta que termina con error no vuelve a la barra:** la pestaña solo muestra Abiertas y Sin confirmar, así que una que falla mientras está oculta deja de estar oculta pero no reaparece arriba. Sigue en Historial (y en Interrumpidas si corresponde) y en los avisos.
- **Una pestaña oculta que ya pedía atención** vuelve a aparecer al reabrir la ventana si la sesión sigue en «Necesitan tu acción»: lo que se vio antes de ocultarla no se guarda.
- **WebGL en la app nativa:** las pruebas usan Chrome y Playwright WebKit, no WKWebView. El dibujo con WebGL, la caída a DOM y la liberación de contextos se comprueban ahí; en la app instalada queda por ver con una tabla real de Claude Code. Si algo se dibuja mal, «Compatible (DOM)» en Configuración vuelve al dibujo de 1.4.2.
- **Con «Compatible (DOM)»** las tablas siguen viéndose como en 1.4.2.
- Los demás límites de [1.4.2](RELEASE_1.4.2.md#límites-conocidos) siguen vigentes. Solo macOS Apple Silicon. DMG sin firma Developer ID ni notarización.
