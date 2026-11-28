# CLAUDE.md

Guía para trabajar en este repositorio. **Qué es la app y cómo se usa:** [README.md](README.md). **Modelo de datos, estado, protocolo del worker y etapas:** [MODEL.md](MODEL.md).

## Proyecto
Cortes 3D es una app web estilo LuBan 3D que divide modelos 3D (sobre todo escaneos STL/OBJ/3MF) en piezas imprimibles con conectores. Usa Vite, Three.js y Manifold WASM dentro de un Web Worker. Está en JavaScript con módulos ES, sin TypeScript y sin framework de interfaz.

## Idioma
- La interfaz, los mensajes al usuario, los comentarios y la documentación van **en español**.
- Los nombres de funciones y variables van en inglés.
- La persona dueña del proyecto programa a nivel intermedio y es nueva en geometría 3D: explica los cambios geométricos en términos claros.

## Comandos
```bash
npm install
npm run dev            # Vite en :5173
npm test               # node test/engine.test.mjs (debe salir todo "OK")
npm run build          # comprueba que compila
node test/bench-scan.mjs 120,120,120   # rendimiento del corte modular
```
En el escritorio de Claude Code, la vista previa está en `.claude/launch.json` con el nombre **`cortes3d`** (puerto 5174). En desarrollo, `window.viewer` expone el visor para depurar desde la consola.

## Arquitectura (resumen)
- `src/engine/`: **motor puro**. No puede importar nada del navegador, de Three.js ni de Vite. Obtiene Manifold con `M()` de `context.js`; los tests lo inicializan con `setWasm()`.
- `src/worker.js`: **única fuente de verdad** del estado (`original`, `pieces`, `planes`, `history`, `final`). Después de cada comando responde con un `snap` completo.
- `src/main.js`: interfaz, secuencia de pasos (`stage()`, `allowed()`, `updateSteps()`) y llamadas al worker con `run()`.
- `src/viewer.js`: solo dibuja. No calcula geometría de las piezas.
- `src/io.js`: lectura y exportación de archivos, en el hilo principal.

## Reglas al cambiar código
1. **Memoria WASM:** todo `Manifold` o `CrossSection` intermedio se libera con `free(...)`. Cuidado con no liberar objetos que siguen en uso: `state.original` puede estar referenciado desde `history`.
2. **Matrices column-major** (16 números, traslación en 12, 13 y 14) en todo el proyecto. Para transformar planos usa `transformPlane()`, que también admite escala no uniforme.
3. **Plano = `{ normal, offset }`** con `n·x = d`; el lado positivo es `n·x > d`. Para pasar al sistema local usa `worldToPlane` / `planeToWorld` / `planePointToWorld`.
4. **Secuencia de pasos:** las reglas están duplicadas a propósito en `main.js` (`allowed()` y los bloqueos de sección) y en `worker.js` (`requireStage()`). Si cambias una, cambia las dos y actualiza las tablas del README y de MODEL.md.
5. **Conectores siempre al final:** se calculan con `finalize()` sobre las piezas finales a partir de `state.planes`. Cada corte nuevo debe registrar sus planos; si no, no habrá conectores en esas caras.
6. **Un corte que no separa nada se revierte** con `ensureCutHappened()`. Mantenlo en los comandos de corte nuevos.
7. **Comandos nuevos del worker:** agrégalos a `handlers`, valida la etapa con `requireStage()`, devuelve un mensaje de error en español entendible y documenta la fila en la tabla de MODEL.md.
8. **Tests:** cualquier cambio en `src/engine/` necesita su caso en `test/engine.test.mjs`. Ejecuta `npm test` y `npm run build` antes de dar algo por terminado.
9. **Verificación visual:** los cambios de interfaz o del visor se comprueban en el navegador (cargar el modelo de ejemplo, cortar, generar conectores y revisar la consola), no solo con los tests.

## Trampas conocidas
- `Manifold.simplify(tol)` **no es monótono** con tolerancias grandes. Usa `simplifyWithTolerance()`, que prueba una secuencia acotada y se queda con el mejor resultado.
- La malla proxy del corte modular es un poco más pequeña que la real: las medidas se inflan en `2 × tolerancia` (`opts._proxyTol`). Sin eso, piezas que "caben" en la búsqueda no caben en la malla real.
- `rayCast(origin, end)` devuelve `distance` como **fracción** del segmento, no en mm.
- Los contactos se detectan rebanando a `±0,01 mm`. Rebanar exactamente en el plano es ambiguo.
- En `index.html`, el atributo `hidden` se fuerza con `[hidden] { display: none !important; }`, porque otras reglas CSS con `display` lo anulaban.
- Arrastrar archivos: hay **un solo** manejador `drop` en `window`. Si se añade otro en un elemento hijo, el archivo se carga dos veces.
- El visor usa `toCreasedNormals` (35°) para que las caras de corte se vean planas. `computeVertexNormals` sombrea mal las aristas vivas.
- `piecesGroup.matrixAutoUpdate = false`: el gizmo del modelo mueve `piecesGroup.matrix` solo para la vista; la geometría real cambia cuando el worker aplica `transform`.

## Git
- Repositorio: `github.com/sfiro/cortes-3d` (público), rama `main`.
- No se suben `node_modules/`, `dist/` ni `.claude/`.
- Los mensajes de commit van en español y describen qué cambió y por qué.
