# Cortes 3D

App web para dividir modelos 3D grandes (escaneos, esculturas, figuras) en piezas que quepan en tu impresora, con conectores para ensamblarlas. Está inspirada en las funciones de LuBan 3D: corte manual, cuadrícula, radial y modular automático.

Todo corre en el navegador, sin servidor. El cálculo geométrico usa [Manifold](https://github.com/elalish/manifold) compilado a WebAssembly, dentro de un Web Worker para que la interfaz no se congele.

## Inicio rápido

Requisitos: Node.js 18 o superior.

```bash
git clone https://github.com/sfiro/cortes-3d.git
cd cortes-3d
npm install
npm run dev        # abre http://localhost:5173
```

| Comando | Qué hace |
|---|---|
| `npm run dev` | servidor de desarrollo con recarga automática |
| `npm test` | pruebas del motor geométrico en Node |
| `npm run build` | versión estática en `dist/`, que se puede publicar en cualquier hosting estático |
| `npm run preview` | sirve la versión de `dist/` |
| `node test/bench-scan.mjs [x,y,z]` | prueba de rendimiento con una malla de ~200 000 triángulos |

## Flujo de trabajo

La app sigue una **secuencia fija de 5 pasos**. Cada paso se desbloquea al completar el anterior; el marcador superior muestra en qué paso estás y cada sección bloqueada explica por qué.

| Paso | Se puede cuando… | Para volver atrás |
|---|---|---|
| 1 Modelo | siempre | cargar otro |
| 2 Preparar (impresora, mover/rotar/escalar) | hay modelo y **aún no se ha cortado** | Deshacer / Reiniciar |
| 3 Cortar (se puede repetir) | hay modelo y **no hay conectores** | Deshacer / Quitar conectores |
| 4 Conectores | **ya hay al menos un corte** | Quitar conectores / Regenerar |
| 5 Exportar | el paso 4 está hecho (aunque sea "Sin conectores") | — |

**¿Por qué este orden?** Los conectores van en las caras de contacto entre piezas, y esas caras solo existen después de cortar. Un corte posterior partiría los pines, así que con conectores puestos no se puede cortar. Transformar va antes de cortar para que cortes y conectores se calculen con el tamaño y la orientación finales.

### 1. Modelo
Arrastra un **STL, OBJ o 3MF** a cualquier parte de la ventana, o usa *Usar modelo de ejemplo*. Elige las *Unidades del archivo*, porque muchos escaneos vienen en metros o centímetros. La malla se repara automáticamente y se muestra un informe de lo que se corrigió. Si supera *Máx. triángulos*, se simplifica.

### 2. Preparar
- **Impresora:** tamaño de la cama y margen de seguridad. Cada pieza muestra ✓ o ✗ según si cabe; se permite girarla sobre cualquiera de sus ejes. Esto se puede cambiar en cualquier paso.
- **Tamaño:** medida final en mm (proporcional o por eje), escala en %, o *Ajustar a impresora*, que escala el modelo entero para que quepa sin cortarlo.
- **Mover:** desplazamiento en X/Y/Z, o *Centrar y apoyar en cama*.
- **Rotar:** botones de ±90° por eje o un ángulo cualquiera. Opcionalmente, el modelo se apoya en la cama después de girarlo.
- **Con el ratón:** gizmo para mover o rotar el modelo; el cambio se aplica al soltar.

### 3. Cortar
Los modos se pueden combinar y repetir. Un corte que no separa nada se revierte solo.
- **Manual:** plano con gizmo (`W` mover, `E` rotar, botones ⊥X/⊥Y/⊥Z). Puede ser infinito o finito (solo corta dentro del rectángulo) y puede aplicarse solo a las piezas seleccionadas (Shift+clic).
- **Cuadrícula:** N divisiones por eje y desplazamiento de los planos, con vista previa.
- **Radial:** gajos alrededor del eje X, Y o Z, giro inicial y anillos concéntricos opcionales.
- **Modular:** cortes automáticos hasta que todas las piezas caben en la impresora. Se ajustan el ancho del haz, los cortes diagonales y la preferencia entre menos piezas y costuras más pequeñas.

### 4. Conectores y números
- **Tipo:** pin macho-hembra o clavija suelta (impresa aparte); forma redonda o cuadrada.
- **Medidas:** radio, profundidad, holgura, pared mínima y número de conectores por cara (*Auto* o 1 a 4).
- **Número de pieza:** se graba en una cara de corte, así queda oculto al pegar.
- **Orden de montaje:** se genera paso a paso.
- **Resumen:** indica cuántos conectores se pusieron y, si falta alguno, por qué y qué ajustar.
- **Rayos X:** los conectores se resaltan a través de las piezas, pines en dorado y agujeros en rojo.

### 5. Exportar
- **ZIP de STL:** un STL por pieza (`pieza_01.stl`…), las clavijas y `montaje.txt` con el orden de montaje y las medidas.
- **3MF:** un solo archivo con todas las piezas como objetos separados.
- **STL seleccionada:** solo las piezas seleccionadas.

### Controles del visor
| Acción | Cómo |
|---|---|
| Girar / desplazar / zoom | arrastrar con el botón izquierdo / el botón derecho / rueda |
| Seleccionar pieza | clic (Shift o Cmd+clic para varias) |
| Ocultar pieza | doble clic en la lista de piezas |
| Separar piezas | control *Explosionar* |
| Deshacer | `Ctrl+Z` / `Cmd+Z` |
| Plegar el panel de piezas | botón ▾ / ▸ |

## Cómo funciona

```
src/
  main.js            interfaz, secuencia de pasos y eventos
  viewer.js          visor Three.js (Z arriba), gizmos, vistas previas, rayos X
  io.js              leer STL/OBJ/3MF, exportar STL/3MF/ZIP
  worker.js          estado (piezas, planos, historial), valida etapas, llama al motor
  engine/            motor geométrico puro (sin navegador: se prueba en Node)
    repair.js        sopa de triángulos → sólido válido; simplificación
    cuts.js          cortes manual, cuadrícula y radial
    connectors.js    contactos, conectores, números y orden de montaje
    modular.js       búsqueda automática de cortes (tipo Chopper)
    font.js          dígitos de 7 segmentos para grabar números
    geom.js          vectores, planos, matrices 4×4, PCA
test/
  engine.test.mjs    pruebas de todo el motor
  bench-scan.mjs     rendimiento con una malla tipo escaneo
```

El modelo de datos, el protocolo del worker y la máquina de etapas están en **[MODEL.md](MODEL.md)**.

### Reparación (`repair.js`)
Manifold solo trabaja con sólidos cerrados y bien orientados, y los escaneos casi nunca lo son:
1. se sueldan los vértices duplicados y se quitan los triángulos degenerados o repetidos;
2. la malla se separa en "cáscaras" (componentes conexas);
3. en cada cáscara se eliminan las aristas con más de 2 caras, se orientan las caras de forma coherente (BFS) y se tapan los agujeros con abanicos de triángulos;
4. todas las cáscaras se juntan con una unión booleana, que resuelve los solapes.

### Cortes (`cuts.js`)
`splitByPlane` divide un sólido en dos y tapa la cara del corte, así que cada pieza sigue siendo imprimible. El plano finito usa una caja como cuchillo (`split(cutter)`). El corte radial intersecta cada pieza con cuñas extruidas y, si hay anillos, con cilindros huecos. Después de cada corte, los trozos desconectados se separan en piezas distintas.

### Conectores (`connectors.js`)
Se colocan **al final**, sobre las piezas ya cortadas. Para cada plano de corte:
1. Cada pieza se lleva al sistema local del plano y se rebana justo encima (`z = +ε`) y justo debajo (`z = −ε`).
2. La intersección de la sección de arriba de una pieza A con la de abajo de otra pieza B es su **cara de contacto**.
3. Esa región se encoge según el radio del conector más la pared mínima. Con un conector, se usa el punto más alejado del borde; con varios, k-means los reparte de forma pareja (en un disco, 2 quedan enfrentados y 3 en triángulo).
4. Con rayos se mide cuánto material hay a cada lado. El pin entra en la pieza con más espacio; si no hay suficiente, ese conector se omite y se informa.
5. El pin se suma a una pieza y el agujero (con holgura) se resta de la otra.

Los números se graban 0,6 mm de profundidad en la cara de contacto más grande de cada pieza, sin tocar los conectores, y se espejan donde hace falta para leerse bien. El orden de montaje recorre en anchura el grafo de contactos, empezando por la pieza más grande.

### Modular automático (`modular.js`)
Se basa en *Chopper: Partitioning Models into 3D-Printable Parts* (Luo, Baran, Rusinkiewicz y Matusik, SIGGRAPH Asia 2012):
- **Árbol BSP:** cada corte plano divide una pieza en dos.
- **Búsqueda en haz:** guarda las B mejores particiones parciales. Para cada una, toma la pieza que más impresiones necesitaría y prueba planos candidatos: 13 direcciones (ejes y diagonales) más sus ejes principales (PCA), con varios desplazamientos, incluidos los que "rebanan" una losa del tamaño exacto de la cama.
- **Puntuación** (menor es mejor): impresiones estimadas, área de las costuras, costuras demasiado finas para un conector y fragmentos diminutos.
- **Velocidad:** la búsqueda se hace sobre una malla simplificada de unos 6 000 triángulos, con las medidas infladas según el error de la simplificación. Después los cortes se aplican a la malla completa.

## Rendimiento

Mac, Node, malla tipo escaneo de 203 000 triángulos:

| Paso | Cama 220×220×250 | Cama 120×120×120 |
|---|---|---|
| Carga + reparación | 0,8 s | 0,8 s |
| Búsqueda modular | 4,9 s (3 piezas) | 25 s (21 piezas) |
| Aplicar cortes a la malla completa | 0,6 s | 1,7 s |
| Conectores + números | 0,3 s | 1 s (105 conectores) |

## Límites conocidos y siguientes pasos
- **Natural Cut** (cortes curvos que siguen la forma) no está implementado todavía.
- Los conectores solo van en caras planas. Las caras curvas de los anillos radiales se pegan sin conector.
- Falta la cola de milano, que necesita definir una dirección de montaje.
- Falta elegir la mejor orientación de impresión de cada pieza (por voladizos y soportes).
- Con camas muy pequeñas y modelos grandes, la búsqueda modular puede tardar decenas de segundos. Bajar el *ancho del haz* la acelera.

## Tecnologías
[Vite](https://vite.dev) · [Three.js](https://threejs.org) · [Manifold](https://github.com/elalish/manifold) (WASM) · [fflate](https://github.com/101arrowz/fflate)
