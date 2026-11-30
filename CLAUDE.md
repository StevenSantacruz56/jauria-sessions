# Continuidad de Jauría para Claude Code

Este archivo es el punto de entrada para retomar el proyecto en otra sesión. Lee el estado actual de Git y de la instalación antes de actuar: los datos de esta sección se verificaron el **24 de noviembre de 2026** y pueden cambiar.

## Estado de la entrega

- La versión estable publicada es **1.4.1**, etiquetada `v1.4.1` sobre `main` el 30 de noviembre de 2026 (rama `feat/1.4.1`). Su [release de GitHub](https://github.com/StevenSantacruz56/jauria-sessions/releases/tag/v1.4.1) contiene el DMG Apple Silicon sin firma Developer ID (SHA-256 `d093a63cc7e540f9ddf7fcee0af95181989deae8783ae4a98d344ae4766e3fd9`, empaquetado desde el build completo sobre `4760cb6`; los commits posteriores hasta la etiqueta solo tocan documentación), `SHA256SUMS` y su recibo JSON. Notas en [docs/RELEASE_1.4.1.md](docs/RELEASE_1.4.1.md). No muevas `v1.4.1`.
- La anterior es **1.4.0**, etiquetada `v1.4.0` sobre `main` el 25 de noviembre de 2026 (la rama `feat/redesign-1.4` entró con el commit de fusión `6db3a20`). La [release de GitHub](https://github.com/StevenSantacruz56/jauria-sessions/releases/tag/v1.4.0) contiene el DMG Apple Silicon sin firma Developer ID, `SHA256SUMS` y su recibo JSON. No muevas las etiquetas existentes (`v1.4.0`, `v1.3.3`) para documentar cambios posteriores.
- El DMG de 1.4.0 tiene SHA-256 `ff21cd4f7ea1ed9137993d7cd8a76061a5efa3ac93d6eded833788eb52db32b3` y se empaquetó desde el build completo sobre `98686e5`; los commits posteriores hasta la etiqueta solo tocan pruebas y documentación. El de 1.3.3 (`b296f6e`) sigue siendo `a59bb4b28ef68c53ea6bd205133cd04375389758cc80fde39ec5a956c91c0f52`. Las notas están en [README.md](README.md), [docs/RELEASE_1.4.0.md](docs/RELEASE_1.4.0.md) y [CHANGELOG.md](CHANGELOG.md).
- **Comprobado en la app instalada (build `98686e5`):** una sesión real de Claude Code y otra de Codex registran «Trabajando» y «Turno terminado». Los avisos de proveedor dependen de `JAURIA_SESSION_TTY`: Claude Code lanza sus hooks sin terminal de control, así que abrir `/dev/tty` no sirve.
- **Sin comprobar en la app real:** «Te necesita» ante una petición de permiso, el clic en una notificación de macOS, Guardar Configuración contra el runner real y un runner 1.3.3 leyendo los ajustes de 1.4.0. Una entrega nueva necesita subir `VERSION`, repetir `python3 scripts/build-macos.py` completo y producir con `scripts/package-macos.py` un DMG, `SHA256SUMS` y recibo propios; actualiza entonces la sección de descarga de [docs/INSTALLATION.md](docs/INSTALLATION.md) y la línea de versión de los README.
- **Defecto en 1.3.3 publicada:** con su propio runner, **Configuración → Guardar** falla siempre («Argumento no permitido»): el bridge solo deja pasar `maxConcurrentSessions` y la app envía también `pulsoAutoAccess`. Corregido en 1.4.0 y recogido en su CHANGELOG y sus notas.
- El trabajo de Pulso, MCP, configuración y avisos está implementado desde 1.3.3. 1.4.0 añade la interfaz nueva (barra lateral Proyectos/Agentes, pestañas con las marcas de proveedor, barra de estado, botones en tres niveles), la paleta, la ventana **Nueva sesión** nueva (botón «Abrir sesión», carpetas recientes, proyecto de Pulso opcional), en Pulso los cajones **Proyecto** y **Sesiones**, el pie de fase, «Dar por terminado» y el **Histórico** (un proyecto archivado es de solo lectura también en el runner), el diálogo **Uso y recursos** (fila del pie de la barra lateral, total de la barra de estado y paleta) y el estado de los agentes en el runner; retira Repositorios. La revisión de Herdr y sus límites están en [docs/HERDR_REVIEW.md](docs/HERDR_REVIEW.md), y las reglas de los avisos en [docs/SESSION_ALERTS.md](docs/SESSION_ALERTS.md).
- **App instalada:** no se sabe qué versión hay en `/Applications/Jauria.app` ni si su runner tiene sesiones vivas; compruébalo (versión del bundle, Configuración → Acerca de y diagnóstico, y procesos) antes de actualizar. Sigue [docs/INSTALLATION.md](docs/INSTALLATION.md#actualizar-una-instalación-existente) cuando las sesiones hayan terminado de forma controlada; cerrar la ventana no termina necesariamente el runner.

## Pulso y acceso de agentes

Pulso es el tablero **local** de proyectos, fases y checkpoints de Jauría. En 1.3.3, cada sesión **nueva** de Claude Code o Codex abierta desde Jauría recibe automáticamente el MCP `jauria-pulso`, con permiso para leer y editar todos los proyectos y crear proyectos. No incluye las tarjetas independientes de **Pendientes**. El interruptor está en **Configuración → Pulso y agentes → Acceso automático a Pulso**, activado por defecto. Las sesiones iniciadas fuera de Jauría no reciben ese permiso.

Una sesión iniciada antes de la actualización no incorpora el MCP a mitad de ejecución. En ella, usa **Configuración → Pulso y agentes → Dar o quitar acceso a una sesión ya abierta** y concede el alcance elegido, o abre una sesión nueva con la app y el runner actualizados. El permiso de Pulso no cambia las aprobaciones nativas del proveedor para archivos, comandos o red. Las políticas manuales recordadas pueden ser más estrechas. Consulta [docs/PULSO.md](docs/PULSO.md#acceso-de-claude-code-y-codex-a-pulso) antes de modificar permisos.

Cada sesión usa un permiso privado revocable; no publiques su archivo, ruta de perfil, token, base SQLite ni transcripciones. El MCP valida el permiso en cada operación. El modo estructurado de Codex solo habilita el MCP de Pulso administrado por Jauría. Si Claude pregunta «¿qué es Pulso?», explica que es el tablero local y comprueba `/mcp` en una **sesión nueva** antes de diagnosticar un fallo de conexión.

## Dónde continuar el código

| Área | Archivos principales |
| --- | --- |
| Interfaz de Configuración y acceso manual | `experiments/tauri-vertical/desktop/src/settings-panel.ts`, `src/agent-permissions.ts`, `src/main.ts` |
| Ajustes y ciclo de sesiones del runner | `experiments/tauri-vertical/runner/src/app_settings.rs`, `src/runner.rs` |
| Admisión de sesiones (límite de plazas, un escritor por worktree) y esquema del perfil | `experiments/tauri-vertical/runner/src/runner.rs`, `src/runner_codex.rs`, `src/storage.rs`, `src/legacy_tasks.rs` |
| Pulso, almacenamiento y MCP | `experiments/tauri-vertical/runner/src/pulso.rs`, `src/pulso_store.rs` (solo lectura de proyectos archivados, `archivedAt`), `src/pulso_mcp.rs`, `src/pulso_mcp_config.rs` |
| Tablero de Pulso en la ventana (Proyecto, Sesiones, Histórico, fases) | `experiments/tauri-vertical/desktop/src/pulso-panel.ts`, `src/pulso-panel.css`, `tests/pulso-panel.test.ts`, `tests/browser/pulso-workbench.test.ts`, `tests/browser/pulso-revision.test.ts` |
| Ventana Nueva sesión | `experiments/tauri-vertical/desktop/src/new-session.ts` (reglas: plazas, motivos, carpetas recientes), `src/ui.ts` (marcado), `src/main.ts` (`openNew`, envío), `tests/new-session.test.ts`, `tests/browser/new-session-dialog.test.ts` |
| Uso y recursos (cuotas y CPU/RAM) | `experiments/tauri-vertical/desktop/src/telemetry.ts`, `src/telemetry.css`; runner `src/resource_tree.rs`, `src/resources.rs`, `src/quotas.rs`, `src/claude_quota.rs` |
| Marcas de proveedor (Claude, OpenAI, terminal) | `experiments/tauri-vertical/desktop/public/brand/proveedores/` (SVG y licencia), `.provider-badge` en `src/style.css` |
| Capturas de la documentación | `experiments/tauri-vertical/desktop/tests/capture-docs.ts` (todas las de 1.4.0 de `docs/screenshots/`) |
| Integración Codex | `experiments/tauri-vertical/runner/src/runner_codex.rs`, `src/codex_runtime.rs`, `src/codex_transport.rs` |
| Pruebas de Configuración | `experiments/tauri-vertical/desktop/tests/settings-panel.test.ts`, `tests/agent-permissions.test.ts` |
| Atención (1.4 E): fuente runner/ventana, regla de «atendida», avisos nativos | `experiments/tauri-vertical/desktop/src/attention-source.ts`, `src/attention.ts`, `src/native-attention.ts`, `src/main.ts` (`isAttended`, `terminalCovered`) |
| Atención en el runner: lector de señales del PTY, registro, vistos y retención | `experiments/tauri-vertical/runner/src/agent_signals.rs`, `src/agent_attention.rs` |
| Contrato RPC cliente ↔ bridge ↔ runner | `experiments/tauri-vertical/runner/src/rpc_contract.rs`, `desktop/src-tauri/src/main.rs` (`bridge_fields`, `validate`), `desktop/tests/fixtures/rpc-contract.json`, `desktop/tests/rpc-contract.test.ts` |
| Barra lateral y barra superior | `experiments/tauri-vertical/desktop/src/agent-list.ts`, `src/sidebar-projects.ts`, `src/top-bar.ts`, `src/alerts-popover.ts` |
| Paneles, selector de sesión, paleta y atajos | `experiments/tauri-vertical/desktop/src/pane-header.ts`, `src/session-picker.ts`, `src/command-palette.ts`, `src/shortcuts.ts`, `src/app-commands.ts` |
| Perfiles con tareas Git antiguas y custodia de procesos | `experiments/tauri-vertical/runner/src/legacy_tasks.rs`, `src/process_custody.rs` |
| Suites de navegador y build | `scripts/browser-tests.py`, `scripts/build-macos.py`, `.github/workflows/macos.yml`, `experiments/tauri-vertical/desktop/tests/browser/` |

Las rutas abreviadas `src/...`, `tests/...` y `desktop/...` en la tabla se resuelven dentro del directorio de su fila (para `desktop/...`, `experiments/tauri-vertical/`). Repositorios y tareas Git (registro, worktree por tarea, revisión, verificación y relevo) se retiraron en la entrega D de 1.4: `legacy_tasks.rs` solo conserva sus tablas para que un perfil antiguo abra igual en 1.4 y en 1.3.x; no vuelvas a leerlas ni a escribirlas. Para entender el comportamiento antes de cambiarlo, consulta también [docs/PULSO.md](docs/PULSO.md), [docs/NATIVE_PERMISSIONS.md](docs/NATIVE_PERMISSIONS.md) y las notas de release.

## Verificación y publicación

Desde la raíz del repositorio:

```sh
git status --short --branch
git log -1 --oneline --decorate
python3 scripts/version.py --check
```

Para reconstruir y ejecutar la batería del proyecto en un Mac Apple Silicon con Xcode Command Line Tools, Rust, Node 24 y npm disponibles en `PATH`:

```sh
python3 scripts/build-macos.py
```

Las capturas de 1.4.0 de `docs/screenshots/` se regeneran con un solo comando, desde `experiments/tauri-vertical/desktop` (Chrome y `npm ci`): `node tests/capture-docs.ts` (con `CAPTURE_DOCS_DIR=/ruta/absoluta` para dejarlas en otra carpeta y revisarlas antes). Usa datos sintéticos; revisa cada imagen antes de publicarla.

El script ejecuta también todas las suites de navegador (Chrome instalado y Playwright WebKit: `npx playwright install webkit` en `experiments/tauri-vertical/desktop`); `--skip-browser-tests` las omite y lo deja escrito en la salida, pero no sirve para validar una entrega. El build de 1.3.3 y sus pruebas pasaron antes de publicar la release; también pasaron 56 pruebas de navegador de Configuración y permisos en Chromium y WebKit (con una frontera Tauri sintética, que por eso no detectó el fallo de Guardar). Si reconstruyes, verifica el artefacto **de esa nueva compilación** y su versión antes de sustituir una instalación. Los paquetes y checksums publicados son inmutables. Una nueva entrega de código necesita incrementar `VERSION`, actualizar documentación y producir sus propios artefactos; no reutilices el DMG ni el checksum de 1.3.3 para 1.4.0.

La distribución actual es macOS Apple Silicon. El DMG publicado **no tiene firma Developer ID ni notarización**; no desactives Gatekeeper ni elimines la cuarentena para forzar su instalación. La revisión de seguridad de 1.3.3 cubrió rutas modificadas, identidad y alcance de permisos, configuración MCP y exposición de credenciales; **no fue una auditoría integral**. La alerta de Dependabot por `glib` 0.18.5 (`GHSA-wrw7-89jp-8q8g`) se clasificó `not_used` para el target macOS porque esa dependencia es del stack GTK de Linux; reevalúala antes de soportar Linux. No añadas perfiles locales, tokens o capturas con datos reales al repositorio ni al paquete.

## Primeros pasos en la próxima sesión

1. Confirma `git status`, rama, `main` remoto, etiqueta y versión real de la app instalada. Este archivo puede quedar desactualizado tras nuevos cambios. La publicada es 1.4.1: no muevas `v1.4.1`, `v1.4.0` ni `v1.3.3`.
2. Lee la petición actual del usuario y las guías enlazadas. Si sigue pendiente actualizar `/Applications/Jauria.app`, verifica si aún hay sesiones administradas vivas y preserva su trabajo; aplica el procedimiento de instalación cuando ya hayan terminado.
3. Comprueba la versión del runner tras abrir la app actualizada y valida Pulso con una sesión nueva de Claude Code o Codex. Una sesión antigua puede requerir acceso manual.
4. Para una entrega nueva: sube `VERSION` con `scripts/version.py`, ejecuta `python3 scripts/build-macos.py` completo (con las suites de navegador), registra los resultados en sus notas y valida en la app nativa empaquetada lo que las pruebas sintéticas no cubren. El CI de la rama tarda 25–30 minutos y es sensible a pruebas de tiempos; después, PR, fusión, etiqueta y release con el DMG, `SHA256SUMS` y el recibo.
