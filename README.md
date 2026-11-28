# Cortes 3D

App web para dividir modelos 3D grandes (escaneos, esculturas, figuras) en piezas que quepan en tu impresora, con conectores para ensamblarlas. Está inspirada en las funciones de LuBan 3D: corte manual, cuadrícula, radial y modular automático.

Todo corre en el navegador. El cálculo geométrico usa [Manifold](https://github.com/elalish/manifold) compilado a WebAssembly, dentro de un Web Worker para que la interfaz no se congele.

## Uso

```bash
npm install
npm run dev        # abre http://localhost:5173
npm test           # pruebas del motor en Node
npm run build      # versión estática en dist/
```

Flujo de trabajo. Es una secuencia fija: cada paso se desbloquea al completar el anterior, y lo indica el marcador superior.

| Paso | Se puede cuando… | Para volver atrás |
|---|---|---|
| 1 Modelo | siempre | cargar otro |
| 2 Preparar (impresora, mover/rotar/escalar) | hay modelo y **aún no se ha cortado** | Deshacer / Reiniciar |
| 3 Cortar (se puede repetir) | hay modelo y **no hay conectores** | Deshacer / Quitar conectores |
| 4 Conectores | **ya hay al menos un corte** | Quitar conectores / Regenerar |
| 5 Exportar | el paso 4 está hecho (aunque sea "Sin conectores") | — |

¿Por qué este orden? Los conectores van en las caras de contacto entre piezas, y esas caras solo existen después de cortar. Además, un corte posterior partiría los pines, así que con conectores puestos no se puede cortar. Transformar va antes de cortar para que los cortes se calculen con el tamaño y la orientación finales. Un corte que no separa nada se revierte solo y no cuenta como paso. La interfaz y el worker validan las mismas reglas.


1. **Modelo**: arrastra un STL, OBJ o 3MF a cualquier parte de la ventana (o usa el modelo de ejemplo). Elige las unidades del archivo. Al cargarlo, la malla se repara automáticamente.
   - **Mover · Rotar · Escalar**: tamaño final en mm (proporcional o por eje), escala en %, *Ajustar a impresora* (escala el modelo entero para que quepa sin cortar), mover en X/Y/Z, *Centrar y apoyar en cama*, giros de ±90° o de cualquier ángulo, y un gizmo para mover o rotar el modelo con el ratón. Funciona antes y después de cortar: las piezas y sus planos de corte se transforman juntos.
2. **Impresora**: tamaño de la cama y margen de seguridad. Cada pieza muestra ✓ o ✗ según si cabe.
3. **Cortar**: puedes combinar modos y repetirlos. Con *Deshacer* (Ctrl+Z) vuelves al paso anterior.
   - **Manual**: un plano con gizmo (`W` mover, `E` rotar). Puede ser infinito o finito (solo corta la zona del rectángulo) y puede aplicarse solo a las piezas seleccionadas (Shift+clic para seleccionar varias).
   - **Cuadrícula**: N divisiones por eje, con desplazamiento de los planos.
   - **Radial**: gajos alrededor del eje X, Y o Z, más anillos concéntricos opcionales.
   - **Modular**: cortes automáticos hasta que todas las piezas caben en la impresora.
4. **Conectores**: pin macho-hembra o clavija suelta, redondo o cuadrado, con radio, profundidad, holgura y pared mínima configurables. Además graba el número de cada pieza en una cara de corte (queda oculto al pegar) y genera el orden de montaje.
5. **Exportar**: ZIP con un STL por pieza más `montaje.txt`, o un solo 3MF con todas las piezas.

En la vista de piezas: clic para seleccionar, doble clic para ocultar. El control *Explosionar* separa las piezas.

## Cómo funciona

```
src/
  main.js            interfaz y eventos
  viewer.js          visor Three.js (Z arriba), gizmo y vistas previas
  io.js              leer STL/OBJ/3MF, exportar STL/3MF/ZIP
  worker.js          guarda el estado (piezas, planos, historial) y llama al motor
  engine/            motor geométrico puro (sin navegador: se prueba en Node)
    repair.js        sopa de triángulos → sólido válido
    cuts.js          cortes manual, cuadrícula y radial
    connectors.js    contactos, conectores, números y orden de montaje
    modular.js       búsqueda automática de cortes (tipo Chopper)
    font.js          dígitos de 7 segmentos para grabar números
    geom.js          vectores, planos, matrices, PCA
test/
  engine.test.mjs    pruebas de todo el motor
  bench-scan.mjs     rendimiento con una malla de ~200k triángulos
```

### 1. Reparación (`repair.js`)
Manifold solo trabaja con sólidos cerrados y bien orientados, y los escaneos casi nunca lo son. Al cargar, el modelo pasa por estos pasos:
- se sueldan los vértices duplicados y se quitan los triángulos degenerados o repetidos;
- la malla se separa en "cáscaras" (componentes conexas);
- en cada cáscara se eliminan las aristas con más de 2 caras, se orientan las caras de forma coherente recorriéndolas en anchura (BFS) y se tapan los agujeros con abanicos de triángulos;
- todas las cáscaras se juntan con una unión booleana, que resuelve los solapes.

### 2. Cortes (`cuts.js`)
`splitByPlane` divide un sólido en dos y tapa la cara del corte, así que cada pieza sigue siendo imprimible. El plano finito usa una caja como cuchillo (`split(cutter)`). El corte radial intersecta cada pieza con cuñas extruidas y, si hay anillos, con cilindros huecos. Después de cada corte, los trozos desconectados se separan en piezas distintas.

### 3. Conectores (`connectors.js`)
Se colocan **al final**, sobre las piezas ya cortadas, para que ningún corte posterior parta un pin. Para cada plano de corte:
1. Cada pieza se lleva al sistema local del plano y se rebana justo encima (`z = +ε`) y justo debajo (`z = −ε`).
2. La intersección de la sección de arriba de una pieza A con la de abajo de otra pieza B es su **cara de contacto** (una región 2D).
3. Esa región se encoge según el radio del conector más la pared mínima. Si hay un solo conector, va en el punto más alejado del borde; si hay varios, k-means los reparte de forma pareja.
4. Con rayos se mide cuánto material hay a cada lado. El pin entra en la pieza con más espacio, y si no hay suficiente, ese conector se omite.
5. El pin se suma a una pieza y el agujero (con holgura) se resta de la otra.

Los números se graban 0,6 mm de profundidad en la cara de contacto más grande de cada pieza, sin tocar los conectores. En la pieza del lado positivo se espejan para que se lean bien. El orden de montaje recorre en anchura el grafo de contactos, empezando por la pieza más grande.

### 4. Modular automático (`modular.js`)
Se basa en *Chopper: Partitioning Models into 3D-Printable Parts* (Luo et al., SIGGRAPH Asia 2012):
- Es un **árbol BSP**: cada corte plano divide una pieza en dos.
- Usa **búsqueda en haz**: guarda las B mejores particiones parciales. Para cada una, toma la pieza que más impresiones necesitaría y prueba planos candidatos: 13 direcciones (ejes y diagonales) más sus ejes principales (PCA), con varios desplazamientos, incluidos los que "rebanan" una losa del tamaño exacto de la cama.
- **Puntuación** (menor es mejor): impresiones estimadas, área de las costuras, costuras demasiado finas para un conector y fragmentos diminutos.
- Para que sea rápido, la búsqueda se hace sobre una malla simplificada de unos 6 000 triángulos, con las medidas infladas según el error de la simplificación. Después los mismos cortes se aplican a la malla completa, usando la región BSP de cada corte.

Para comprobar si una pieza cabe se usa la caja alineada a los ejes y la caja orientada por PCA, y se permite girar la pieza en cualquiera de sus 3 ejes.

## Rendimiento (Mac, Node, malla tipo escaneo de 203 000 triángulos)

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
