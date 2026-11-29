# Modelo de datos y arquitectura

Este documento describe **qué datos maneja Cortes 3D, dónde viven y cómo fluyen**. Para usar la app, ver el [README](README.md). Para las reglas de trabajo en el código, ver [CLAUDE.md](CLAUDE.md).

## 1. Arquitectura

```mermaid
flowchart LR
  subgraph Hilo principal
    UI["main.js<br/>interfaz, etapas, validación"]
    V["viewer.js<br/>Three.js: piezas, gizmos,<br/>vistas previas, marcadores"]
    IO["io.js<br/>leer STL/OBJ/3MF<br/>exportar STL/3MF/ZIP"]
  end
  subgraph Web Worker
    W["worker.js<br/>estado + historial<br/>valida etapas"]
    E["engine/*<br/>motor geométrico puro"]
    MF[("Manifold WASM")]
  end
  IO -- "Float32Array (sopa de triángulos)" --> UI
  UI -- "{id, cmd, args}" --> W
  W -- "progress / done{result, snap} / error" --> UI
  UI -- "snap.pieces, snap.markers" --> V
  W --> E --> MF
```

- **El hilo principal no hace geometría pesada.** Solo dibuja, gestiona la interfaz y lee o escribe archivos.
- **El worker es la única fuente de verdad** del estado geométrico. Después de cada comando devuelve una foto completa (`snap`) y la interfaz se redibuja desde ella.
- **`engine/` no depende del navegador ni de Vite.** Recibe la instancia WASM con `setWasm()` y se prueba en Node (`npm test`).

## 2. Convenciones

| Tema | Convención |
|---|---|
| Unidades | milímetros. El archivo se escala al cargar según "Unidades del archivo". |
| Ejes | **Z hacia arriba**. La cama de impresión es el plano XY y el modelo se apoya en `z = 0`, centrado en X/Y. |
| Vectores | arrays `[x, y, z]`. |
| Matrices 4×4 | array de 16 números **column-major** (igual que Three.js `Matrix4.elements` y Manifold `Mat4`). La traslación va en los índices 12, 13 y 14. |
| Plano | `{ normal: [nx,ny,nz] (unitaria), offset: d }` con la ecuación `n·x = d`. El **lado positivo** es `n·x > d`. |
| Sistema local de un plano | base dextrógira `(u, v, n)` de `planeBasis(normal)`. `worldToPlane(plane)` lleva el plano a `z = 0`. |
| Región 2D | `CrossSection` de Manifold en coordenadas `(u, v)` del plano. |
| Memoria WASM | cada `Manifold` o `CrossSection` se libera con `free(...)` cuando deja de usarse. |

## 3. Entidades

### Pieza (`Manifold`)
Un sólido cerrado y orientado (2-manifold). Se crea con `buildManifold()` al cargar el modelo y con cada corte. Después de cortar, `decomposeAll()` separa los trozos desconectados y descarta astillas de volumen menor que `minVolume` (1e-6 del volumen del modelo). Una pieza puede contener un hueco cerrado (modelo vaciado): `decompose()` lo devuelve como componente con volumen negativo, y `decomposeAll()` lo vuelve a restar de la pieza que lo contiene.

### Informe de reparación (`buildManifold → report`)
```js
{ inputTriangles, weldedVertices, removedDegenerate, removedNonManifold,
  flippedFaces, holesFilled, components, failedComponents, notes: string[] }
```

### Plano de corte (`Plane`)
Cada comando de corte agrega sus planos a `state.planes`. **Los planos no son las piezas**: solo indican dónde buscar caras de contacto al generar los conectores. Un plano puede aparecer repetido; `uniquePlanes()` elimina los duplicados, incluidos los que tienen la normal invertida.

### Corte BSP (solo modular)
```js
{ plane, region: [{ normal, offset, sign: ±1 }...], bbox }
```
`region` es la intersección de semiespacios de los cortes anteriores (región convexa del árbol BSP). `applyPartition()` repite cada corte sobre la malla completa, pero solo en las piezas cuyo centro cae dentro de `region` y cerca de `bbox`.

### Contacto (`findContacts`)
```js
{ plane, a /* índice, lado + */, b /* índice, lado − */, region: CrossSection, area }
```
Se obtiene rebanando cada pieza a `z = ±ε` (ε = 0,01 mm) en el sistema local del plano: `region = secciónA(+ε) ∩ secciónB(−ε)`, con A ≠ B. Se guardan todos los contactos de área ≥ 0,05 mm², porque los usa el orden de montaje aunque no quepa un conector.

### Opciones de conector (`DEFAULT_CONNECTOR_OPTS`)
```js
{ type: 'pin' | 'dowel' | 'none', shape: 'round' | 'square', radius: 2.5, depth: 8,
  tolerance: 0.2, wall: 1.5, count: 'auto' | n, labels: true, labelDepth: 0.6,
  shell: { solid } | null }   // modelo vaciado: modelo macizo original (refuerzos de conectores)
```

### Resultado final (`finalize → state.final`)
```js
{
  pieces: Manifold[],          // piezas con pines sumados, agujeros y números restados
  extras: [{ manifold, note }],// clavijas sueltas (tipo 'dowel')
  contacts: [{ a, b, area, connectors }],
  numbers: number[],           // número grabado por pieza (de abajo a arriba, luego en X)
  labels: [{ piece, number, height }],
  assembly: [{ step, text, piece, to }],
  stats: { contacts, connectors, faceTooSmall, tooThin, bosses, bossVolume, shell },
  markers: [{ piece, kind: 'pin' | 'hole', center, dir, radius, length, shape }],
}
```
`markers` describe la geometría de cada pin y agujero para resaltarlos en el visor ("rayos X"). No forman parte de la malla exportada.

### Vaciado (`state.hollow`)
```js
{ solid /* modelo antes de vaciar */, cavity /* Manifold del hueco */, wall, removedVolume, solidVolume, cell, drains, view /* malla del hueco */ }
```
El modelo entero se vacía en el paso 2 (`hollowModel`): `state.original` pasa a ser la cáscara. Después se corta la cáscara. En el paso 4, `finalize` recibe `shell: { solid }` y pone cada conector en la pared con un refuerzo (`shellPoints`, `bossSolid`, `bossFits`); los números van en una pequeña placa igual. Las piezas siguen huecas.

> Un modelo vaciado y cerrado tiene dos superficies: la exterior y la del hueco. Nunca uses `decompose()` directamente con él, porque separaría el hueco y la pieza quedaría maciza; usa `decomposeAll()`, que lo reincorpora. Un test lo comprueba.

## 4. Estado del worker

```js
state = {
  original,   // Manifold: modelo completo (ya transformado). Se usa para Reiniciar, la caja y minVolume
  pieces,     // Manifold[]: piezas actuales, antes de los conectores
  planes,     // Plane[]: planos de todos los cortes hechos
  history,    // [{ pieces, planes, original, hollow }] pila de Deshacer (máx. 20)
  hollow,     // null o datos del vaciado (ver arriba)
  final,      // resultado de finalize() o null
  printer,    // [x, y, z] mm
  margin,     // mm
}
```

**Invariantes:**
- `final` siempre se calcula a partir de `pieces` y `planes`. Cualquier cambio en ellos lo borra (`clearFinal()`).
- Cada entrada de `history` es una copia propia de las piezas. El `original` de una entrada solo se libera cuando ninguna otra entrada ni el estado actual lo usan.
- Un corte que no aumenta el número de piezas se revierte (`ensureCutHappened`) y lanza un error explicativo, con diagnóstico (piezas antes/después, medidas, triángulos y estado de la malla).
- Repetir planos ya cortados (`alreadyCut`) se rechaza antes de cortar, con un mensaje que explica cómo cambiar los cortes. No se rechaza si alguna pieza atraviesa el plano (por ejemplo, tras unir piezas).
- Unir piezas (`mergePieces`) no quita planos de `state.planes`: siguen separando al resto. Entre las piezas unidas ya no hay contacto, así que `finalize` no pone conectores ahí.

## 5. Etapas (máquina de estados)

```mermaid
stateDiagram-v2
  [*] --> EMPTY
  EMPTY --> MODEL: load
  MODEL --> MODEL: transform / setPrinter / reset
  MODEL --> CUT: manual / grid / radial / modular (si corta algo)
  CUT --> CUT: más cortes / merge (unir piezas)
  CUT --> MODEL: undo (hasta 0 planos) / reset
  CUT --> DONE: finalize
  MODEL --> MODEL: hollow / unhollow
  MODEL --> DONE: finalize (sin cortes: solo números)
  DONE --> DONE: finalize (regenerar)
  DONE --> CUT: unfinalize
  DONE --> MODEL: unfinalize (si no había cortes)
  MODEL --> MODEL: load (otro modelo)
```

| Etapa | Condición | Permitido |
|---|---|---|
| `EMPTY` | sin modelo | `load` |
| `MODEL` | modelo, `planes.length == 0` | `transform` (si no está vaciado), `hollow` / `unhollow`, cortes, `finalize` |
| `CUT` | `planes.length > 0`, sin `final` | cortes, `finalize` |
| `DONE` | `final != null` | `finalize` (regenerar), `unfinalize`, exportar |

Las reglas se validan dos veces: en la interfaz (`allowed()` en `main.js`, que bloquea secciones y muestra el motivo) y en el worker (`requireStage()`). **Si se cambia una regla, hay que cambiarla en los dos sitios.**

## 6. Protocolo del worker

Mensaje de la interfaz al worker: `{ id, cmd, args }`. Respuestas:
- `{ id, type: 'progress', text }`: progreso, puede llegar varias veces;
- `{ id, type: 'done', result, snap, ms }`: listo; los buffers de `snap` se transfieren sin copiarse;
- `{ id, type: 'error', message }`: error con un mensaje para el usuario.

| `cmd` | `args` | `result` | Etapa requerida |
|---|---|---|---|
| `load` | `{ positions?, indices?, scale, maxTris }` (sin `positions` = modelo de ejemplo) | `{ report, triangles, volume }` | cualquiera |
| `setPrinter` | `{ printer, margin }` | — | cualquiera |
| `transform` | `{ matrix?, dropToBed, center }` | `{ dims }` | `MODEL`, sin vaciar |
| `hollow` | `{ wall, drainHoles, drainDiameter }` | `{ removedVolume, cell, drains }`. Error si la pared es demasiado fina para el tamaño (sugiere la mínima) | `MODEL`, sin vaciar |
| `unhollow` | — | — | `MODEL` |
| `manual` | `{ center, n, u, width, height, infinite, only? }` | — | `MODEL` / `CUT` |
| `grid` | `{ counts:[nx,ny,nz], offsets:[ox,oy,oz] }` | — | `MODEL` / `CUT` |
| `radial` | `{ axis, sectors, angleOffset, rings, centerOffset? }` | — | `MODEL` / `CUT` |
| `modular` | `{ beamWidth, maxCuts, diagonals, connectorRadius, weights }` | — | `MODEL` / `CUT` |
| `merge` | `{ indices }` (índices de `snap.pieces`, 2 o más) | `{ merged, count }`: índice de la pieza unida en la nueva lista. Error si no se tocan | `MODEL` / `CUT` |
| `finalize` | opciones de conector (el worker añade `shell` si el modelo está vaciado) | `stats` | `MODEL` / `CUT` / `DONE` |
| `previewHollow` | `{ wall, maxCells? }` | `{ solidVolume, cavityVolume, cell, thin, minWall, pieces, positions, indices }`: cavidad de todas las piezas actuales, sin conectores; no cambia el estado | `MODEL` |
| `saveProject` | `{ ui, name, silent? }` | `{ bytes, size }`: el `.cortes3d` (ZIP). No devuelve `snap` | con modelo |
| `openProject` | `{ bytes }` | `{ name, savedAt, ui, stats }`. Sustituye todo el estado; si se guardó con el paso 4 hecho, lo regenera | cualquiera |
| `unfinalize` | — | — | `DONE` |
| `undo`, `reset` | — | — | con modelo |

### Foto del estado (`snap`)
```js
{
  pieces: [{ positions: Float32Array, indices: Uint32Array, volume, dims, center,
             fits, tris, kind: 'piece' | 'dowel', number, note? }],
  modelBox: { min, max },
  planes: number,          // cantidad de planos (para decidir la etapa)
  canUndo, finalized,
  assembly, contacts, stats, markers,
  cavity,                  // malla del hueco para dibujarla (copia), o null
  hollow,                  // { wall, removedVolume, solidVolume, cell, drains } o null
}
```
Con conectores generados, `pieces` va ordenado por `number`. Las clavijas sueltas van al final y `markers[i].piece` ya apunta a ese orden.

## 7. Proyecto `.cortes3d`

ZIP con:
- `project.json`: `{ format: 'cortes3d', version: 1, name, savedAt, ui, state }`
  - `ui`: `{ fields: { idDelCampo: valor }, tab, cutPlane: { position, quaternion }, modelInfo }`, es decir, todos los campos de la interfaz (`collectUI` / `applyUI` en `main.js`);
  - `state`: `{ pieces (cantidad), planes, printer, margin, hollow (datos sin mallas), finalOpts }`.
- `meshes/original.bin`, `meshes/piece_<i>.bin` y, si está vaciado, `meshes/solid.bin` y `meshes/cavity.bin`. Formato: cabecera `Uint32[numProp, nFloats, nÍndices, nMerges]` + `vertProperties` + `triVerts` + `mergeFromVert` + `mergeToVert` (`encodeMesh` / `decodeMesh`).

Al abrir, todo se decodifica antes de tocar el estado; si algo falla, el proyecto actual queda intacto. Una versión más nueva del formato se rechaza con un mensaje.

**Autoguardado:** IndexedDB del navegador, base `cortes3d`, almacén `autosave`, clave `last` → `{ name, savedAt, bytes, ui }`. Se guarda el proyecto entero tras cada comando de geometría (`GEOMETRY_CMDS`, con 1,5 s de espera) y solo `ui` al cambiar un ajuste.

## 8. Flujo de cada operación

1. **Cargar:** `readModelFile` junta todas las mallas del archivo en una sopa `Float32Array` (con sus transformaciones aplicadas). Después `buildManifold` repara, se escala según las unidades, se simplifica si supera `maxTris` y se apoya en la cama.
2. **Transformar:** la interfaz construye la matriz (`mat4Scale`, `mat4Rotate` o `mat4Translate`, con `aroundPivot` en el centro del modelo) y el worker la aplica a `original` y a `pieces`. Con `dropToBed`, después vuelve a apoyar el modelo en `z = 0`.
3. **Cortar:** se llama a la función del motor y se agregan sus planos a `state.planes`.
   **Unir:** `mergePieces` hace la unión booleana de las piezas seleccionadas y comprueba con `decomposeAll` que el resultado sea **un** sólido (si no, no se tocaban).
4. **Modular:** `searchPartition` trabaja sobre una malla proxy simplificada (unos 6 000 triángulos) con búsqueda en haz; después `applyPartition` aplica esos cortes a la malla completa.
5. **Vaciar (paso 2):** `hollowModel` calcula la cavidad (`innerCavity`: vóxeles → transformada de distancia → `levelSet`, sin burbujas sueltas diminutas), la resta del modelo y añade los agujeros de escape. Si la celda posible es mayor que pared/1,5, no vacía (`tooCoarse`) y devuelve `minWall`.
6. **Conectores (paso 4):** `finalize` busca los contactos, elige puntos con `pickPoints` (punto más alejado del borde o k-means), mide el material a cada lado con `rayCast` y suma los pines y resta agujeros y números. Con un modelo vaciado, antes de eso añade un refuerzo macizo alrededor de cada conector. También calcula el orden de montaje.
7. **Exportar:** se hace en el hilo principal a partir de los buffers de `snap` (`toZipSTL` / `to3MF`).
