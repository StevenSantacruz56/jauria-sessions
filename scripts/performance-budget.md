# PR 6 · medición local de rendimiento

Ejecutar en el mismo Mac, con la misma resolución, alimentación y carga de fondo, primero Jauría 1.4.4 y después la candidata. Abrir 12 sesiones locales (8 vivas y 4 terminadas), repartidas entre `~` y otras carpetas. Usar una carga de salida sintética sin datos privados. Hacer cinco rondas por versión, alternando los ocho terminales vivos. Reiniciar la aplicación entre versiones.

Guardar dos archivos JSON locales, fuera del repositorio. Cada archivo lleva esta forma:

```json
{
  "mac": "identificador local igual en ambos archivos",
  "version": "1.4.4",
  "sessions": 12,
  "liveSessions": 8,
  "sessionSwitchMs": [100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100],
  "attentionMs": [1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000, 1000],
  "idleCpuPercent": [10, 10, 10, 10, 10],
  "idleRamMiB": [500, 500, 500, 500, 500],
  "webglContexts": [1, 2, 1, 2, 1]
}
```

Los números son ejemplos, no resultados. Ambos archivos deben incluir todas las mediciones; en el candidato usar una versión real distinta de 1.4.4. Medir `sessionSwitchMs` con `performance.now()` desde el clic de una pestaña hasta el primer `requestAnimationFrame` en que su terminal ya está visible; tomar 20 cambios entre sesiones ya renderizadas, descartando el primer cambio. Medir `attentionMs` desde la emisión de una señal sintética de atención hasta que aparece la indicación en la ventana, 20 veces, incluyendo ventanas en reposo. Medir CPU y RAM en «Uso y recursos» cada 10 segundos durante un minuto sin entrada ni salida, después de 30 segundos de reposo; registrar el total de Jauría solo si la telemetría incluye el motor web y no indica medición parcial. Medir `webglContexts` al cambiar de sesión, abrir Historial, dividir paneles y volver, contando contextos WebGL2 vivos; registrar al menos cinco valores. No copiar la salida de terminales ni diagnósticos de sesiones reales a los archivos.

Comparar con `node scripts/performance-budget.mjs base.json candidata.json`. El comando sale con código 1 si algún presupuesto falla y con 2 si faltan datos. Los límites iniciales son cambio de sesión p95 <150 ms, atención p95 ≤3000 ms, máximo dos contextos WebGL activos y medianas de CPU/RAM en reposo sin incremento superior al mayor entre 10 % y el margen de ruido (1 punto de CPU o 50 MiB). Una cifra de telemetría parcial invalida la ronda y debe repetirse. Conservar ambos JSON como evidencia local de la comparación; el script no transmite datos.
