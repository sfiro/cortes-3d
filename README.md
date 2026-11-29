# Cortes 3D

App web para dividir modelos 3D grandes (escaneos, esculturas, figuras) en piezas que quepan en tu impresora, con conectores para ensamblarlas. Está inspirada en las funciones de LuBan 3D: corte manual, cuadrícula, radial y modular automático.

Todo el cálculo ocurre en tu navegador: los modelos no se suben a ningún sitio. El cálculo geométrico usa [Manifold](https://github.com/elalish/manifold) compilado a WebAssembly, dentro de un Web Worker para que la interfaz no se congele.

## Cómo abrir la app (Mac y Windows)

La app corre en el navegador, pero necesita un pequeño servidor local; por eso no basta con abrir `index.html`. Para eso están los lanzadores de doble clic.

**1. Instala Node.js (una sola vez).** Descarga la versión **LTS** desde [nodejs.org](https://nodejs.org/es/download) e instálala con las opciones por defecto. Hace falta la versión 20.19 o superior.

**2. Consigue el proyecto.** Puedes clonarlo con git, o en GitHub pulsar **Code → Download ZIP** y descomprimirlo.

**3. Haz doble clic en el lanzador:**

| Sistema | Archivo | Notas |
|---|---|---|
| **Windows** | `Iniciar Cortes 3D.bat` | Si Windows muestra "Windows protegió su PC", pulsa *Más información → Ejecutar de todas formas*. |
| **Mac** | `Iniciar Cortes 3D.command` | Si macOS dice que no puede abrirlo, haz **clic derecho → Abrir → Abrir** (solo la primera vez). |

La primera vez instala lo necesario, lo que tarda alrededor de un minuto y requiere internet. Después se abre la app en tu navegador. **Deja abierta la ventana negra** mientras usas la app; para cerrarla, cierra esa ventana o pulsa `Ctrl+C`.

Si prefieres la terminal, funciona igual en los dos sistemas:

```bash
npm install
npm start          # abre http://localhost:5173 en el navegador
```

## Para desarrollar

| Comando | Qué hace |
|---|---|
| `npm start` | servidor local y abre la app en el navegador |
| `npm run dev` | servidor de desarrollo con recarga automática (sin abrir el navegador) |
| `npm test` | pruebas del motor geométrico en Node |
| `npm run build` | versión estática en `dist/`, que se puede publicar en cualquier hosting estático |
| `npm run preview` | sirve la versión de `dist/` |
| `node test/bench-scan.mjs [x,y,z]` | prueba de rendimiento con una malla de ~200 000 triángulos |
| `node test/try-model.mjs modelo.stl [pared]` | prueba un STL real: reparar, vaciar y cortar, con tiempos y volúmenes |

## Flujo de trabajo

La app sigue una **secuencia fija de 5 pasos**. Cada paso se desbloquea al completar el anterior; el marcador superior muestra en qué paso estás y cada sección bloqueada explica por qué.

| Paso | Se puede cuando… | Para volver atrás |
|---|---|---|
| 1 Modelo | siempre | cargar otro |
| 2 Preparar (impresora, mover/rotar/escalar, **vaciado**) | hay modelo y **aún no se ha cortado**. Con el modelo vaciado no se puede mover, rotar ni escalar | Deshacer / Reiniciar / Quitar vaciado |
| 3 Cortar (se puede repetir) | hay modelo y **el paso 4 no está hecho** | Deshacer / Deshacer paso 4 |
| 4 Conectores y números | hay modelo (los conectores necesitan al menos un corte) | Deshacer paso 4 / Regenerar |
| 5 Exportar | el paso 4 está hecho (aunque sea "Sin conectores") | — |

**¿Por qué este orden?** Los conectores van en las caras de contacto entre piezas, y esas caras solo existen después de cortar. Un corte posterior partiría los pines, así que con el paso 4 hecho no se puede cortar. El vaciado va **antes** de cortar: se vacía el objeto entero y después se corta la cáscara. Cada cara de corte queda como un anillo del grosor de la pared; en el paso 4 cada conector se coloca en la pared con un pequeño **refuerzo** macizo, y las piezas siguen huecas. Transformar va antes de cortar para que todo se calcule con el tamaño y la orientación finales.

### 1. Modelo
Arrastra un **STL, OBJ o 3MF** a cualquier parte de la ventana, o usa *Usar modelo de ejemplo*. También puedes abrir un proyecto guardado (`.cortes3d`). Elige las *Unidades del archivo*, porque muchos escaneos vienen en metros o centímetros. La malla se repara automáticamente y se muestra un informe de lo que se corrigió. Si supera *Máx. triángulos*, se simplifica.

### 2. Preparar
- **Impresora:** tamaño de la cama y margen de seguridad. Cada pieza muestra ✓ o ✗ según si cabe; se permite girarla sobre cualquiera de sus ejes. Esto se puede cambiar en cualquier paso.
- **Tamaño:** medida final en mm (proporcional o por eje), escala en %, o *Ajustar a impresora*, que escala el modelo entero para que quepa sin cortarlo.
- **Mover:** desplazamiento en X/Y/Z, o *Centrar y apoyar en cama*.
- **Rotar:** botones de ±90° por eje o un ángulo cualquiera. Opcionalmente, el modelo se apoya en la cama después de girarlo.
- **Con el ratón:** gizmo para mover o rotar el modelo; el cambio se aplica al soltar.
- **Vaciado (hollow):** se hace aquí, después de elegir el tamaño.
  - Activa "Vaciar el modelo", elige la pared (mm) y, si imprimes en resina, los agujeros de escape.
  - La **vista previa** dibuja el hueco en naranja y estima el ahorro: % de material, cm³ y gramos de PLA macizo frente a hueco.
  - Con **Aplicar vaciado** el objeto entero queda hueco de verdad. Desde ese momento no se puede mover, rotar ni escalar, porque la pared cambiaría de grosor; *Quitar vaciado* lo deshace.
  - En el paso 3 se corta la cáscara.

### 3. Cortar
Los modos se pueden combinar y repetir.
- Un corte que no separa nada se revierte solo.
- Repetir exactamente los mismos planos avisa de que esos cortes ya están hechos.
- Una cuadrícula distinta sobre un modelo ya cortado **se suma** a los cortes anteriores; para cambiarla, primero pulsa Deshacer o Reiniciar.
- En un modelo vaciado, un trozo que conserva un hueco cerrado lo mantiene dentro: no se rellena.
- **Manual:** plano con gizmo (`W` mover, `E` rotar, botones ⊥X/⊥Y/⊥Z). Puede ser infinito o finito (solo corta dentro del rectángulo) y puede aplicarse solo a las piezas seleccionadas (Shift+clic).
- **Cuadrícula:** N divisiones por eje y desplazamiento de los planos, con vista previa.
- **Radial:** gajos alrededor del eje X, Y o Z, giro inicial y anillos concéntricos opcionales.
- **Modular:** cortes automáticos hasta que todas las piezas caben en la impresora. Se ajustan el ancho del haz, los cortes diagonales y la preferencia entre menos piezas y costuras más pequeñas.
- **Unir piezas:** selecciona 2 o más piezas vecinas (Shift+clic en el visor o en la lista) y pulsa *Unir piezas seleccionadas*. Vuelven a ser una sola pieza, sin costura, y solo se elimina el corte entre ellas; el resto sigue cortado y ahí no se pondrán conectores. Funciona también con modelos vaciados (los huecos se juntan). Si las piezas no comparten una cara de corte, la app avisa. Se puede deshacer, y la pieza unida se puede volver a cortar por el mismo plano.

### 4. Conectores y números
- **Modelo vaciado:** las piezas quedan huecas y abiertas por la cara de corte (un anillo del grosor de la pared). Como un pin no cabe en 3 mm, cada conector lleva un **refuerzo**: un pequeño cilindro macizo pegado a la cara interior de la pared, solo alrededor del conector y recortado para no asomar del modelo. El número de pieza se graba en una pequeña placa igual, junto a la pared. El resto de la pieza sigue hueco.
- **Tipo:** pin macho-hembra o clavija suelta (impresa aparte); forma redonda o cuadrada.
- **Medidas:** radio, profundidad, holgura, pared mínima y número de conectores por cara (*Auto* o 1 a 4).
- **Número de pieza:** se graba en una cara de corte, así queda oculto al pegar.
- **Orden de montaje:** se genera paso a paso.
- **Resumen:** indica cuántos conectores se pusieron y, si falta alguno, por qué y qué ajustar.
- **Rayos X:** los conectores se resaltan a través de las piezas, pines en dorado y agujeros en rojo.

### Guardar y retomar un proyecto
- **💾 Guardar proyecto** (o `Ctrl/Cmd+S`) descarga un archivo **`.cortes3d`** con todo el trabajo: el modelo (ya reparado, escalado y rotado), el vaciado, las piezas y los cortes (incluidas las piezas unidas) y toda la configuración (impresora, conectores, cuadrícula, pestaña, plano manual…). Si el paso 4 estaba hecho, al abrir se regeneran los mismos conectores.
- **📂 Abrir proyecto**, o arrastrar el `.cortes3d` a la ventana, deja la app exactamente como estaba. El archivo sirve en cualquier equipo (Mac o Windows).
- **Autoguardado:** tras cada cambio, el proyecto se guarda solo en el navegador (arriba aparece "Autoguardado hh:mm"). Al volver a abrir la app te ofrece **Recuperar** o **Descartar**. Ese guardado vive solo en ese navegador y ese equipo; para llevar el trabajo a otro sitio usa el archivo.
- Las mallas se guardan en el formato interno de Manifold, **sin pérdida**. El historial de *Deshacer* no se guarda. Tamaño orientativo: el escaneo de 80 cm vaciado y cortado en 14 piezas ocupa 7,3 MB.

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
| Ver el interior (vaciado) | casilla *Ver hueco* (en naranja) y control *Sección*, que recorta la vista a una altura |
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
    connectors.js    contactos, conectores, números, orden de montaje; refuerzos en piezas huecas
    hollow.js        vaciado del modelo entero (vóxeles + transformada de distancia + levelSet)
    regions.js       elegir puntos dentro de una región 2D
    planes.js        utilidades de listas de planos (quitar duplicados)
    project.js       proyecto .cortes3d: empaquetar y leer mallas sin pérdida
    modular.js       búsqueda automática de cortes (tipo Chopper)
    font.js          dígitos de 7 segmentos para grabar números
    geom.js          vectores, planos, matrices 4×4, PCA
test/
  engine.test.mjs    pruebas de todo el motor
  bench-scan.mjs     rendimiento con una malla tipo escaneo
  try-model.mjs      probar un STL real (reparar, vaciar, cortar)
```

El modelo de datos, el protocolo del worker y la máquina de etapas están en **[MODEL.md](MODEL.md)**.

### Reparación (`repair.js`)
Manifold solo trabaja con sólidos cerrados y bien orientados, y los escaneos casi nunca lo son:
1. se sueldan los vértices duplicados y se quitan los triángulos degenerados o repetidos;
2. la malla se separa en "cáscaras" (componentes conexas);
3. en cada cáscara se eliminan las aristas con más de 2 caras, se orientan las caras de forma coherente (BFS) y se tapan los agujeros con abanicos de triángulos;
4. todas las cáscaras se juntan con una unión booleana, que resuelve los solapes.

### Cortes (`cuts.js`)
`splitByPlane` divide un sólido en dos y tapa la cara del corte, así que cada pieza sigue siendo imprimible. El plano finito usa una caja como cuchillo (`split(cutter)`). El corte radial intersecta cada pieza con cuñas extruidas y, si hay anillos, con cilindros huecos. Después de cada corte, los trozos desconectados se separan en piezas distintas (`decomposeAll`). En un modelo vaciado, `decompose` también separaría un hueco cerrado (volumen negativo) de la pieza que lo rodea, que quedaría maciza; por eso cada hueco se vuelve a restar de su pieza.

### Conectores (`connectors.js`)
Se colocan **al final**, sobre las piezas ya cortadas. Para cada plano de corte:
1. Cada pieza se lleva al sistema local del plano y se rebana justo encima (`z = +ε`) y justo debajo (`z = −ε`).
2. La intersección de la sección de arriba de una pieza A con la de abajo de otra pieza B es su **cara de contacto**.
3. Esa región se encoge según el radio del conector más la pared mínima. Con un conector, se usa el punto más alejado del borde; con varios, k-means los reparte de forma pareja (en un disco, 2 quedan enfrentados y 3 en triángulo).
4. Con rayos se mide cuánto material hay a cada lado. El pin entra en la pieza con más espacio; si no hay suficiente, ese conector se omite y se informa.
5. El pin se suma a una pieza y el agujero (con holgura) se resta de la otra.

Los números se graban 0,6 mm de profundidad en la cara de contacto más grande de cada pieza, sin tocar los conectores, y se espejan donde hace falta para leerse bien. El orden de montaje recorre en anchura el grafo de contactos, empezando por la pieza más grande.

### Vaciado (`hollow.js`)
1. **Vóxeles:** el modelo se rebana en capas Z y cada fila se rellena entre los cruces con el contorno. Así se sabe qué celdas están dentro. La celda mide ~pared/6, con un máximo de 6 millones de celdas. Si para el tamaño del modelo la celda no queda más fina que la pared (celda > pared/1,5), la cáscara podría salir con agujeros: la app no vacía y sugiere la pared mínima fiable. Por ejemplo, en un modelo de 80 cm la pared mínima es de unos 8 mm.
2. **Transformada de distancia exacta** (Felzenszwalb y Huttenlocher): para cada celda interior, la distancia a la superficie. Se calcula en 3 pasadas 1D.
3. **Cavidad:** `Manifold.levelSet` extrae la superficie "distancia = pared"; se resta del modelo y se añaden los agujeros de escape.
4. **Conectores en piezas huecas** (paso 4, en `connectors.js`):
   - los puntos se eligen dentro de la sección maciza original, a un radio de refuerzo del borde exterior (para no asomar) y pegados al anillo de la pared (para unirse a ella);
   - cada refuerzo es un cilindro de radio `r + holgura + pared mínima` y largo `profundidad + pared + …` a cada lado del corte, recortado al modelo original;
   - se descarta si no toca su pieza o si invade otra;
   - el pin y el agujero van dentro de los refuerzos.

La pared real tiene un error de ± media celda; el resumen lo indica.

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

Vaciado (paso 2):

| Modelo | Pared | Celda | Tiempo |
|---|---|---|---|
| Ejemplo (33 cm) | 3 mm | 1,5 mm | 4,6 s |
| Ejemplo (33 cm) | 10 mm | 1,7 mm | 3,0 s |
| Escaneo real de 80 cm (248 000 triángulos) | 30 mm | 5 mm | 4,7 s |

Con ese escaneo, pared de 30 mm y cuadrícula 2×2×2: 14 piezas huecas y 59 conectores. Lo que se exporta pesa 59 538 cm³, frente a 164 401 cm³ macizo.

## Límites conocidos y siguientes pasos
- **Natural Cut** (cortes curvos que siguen la forma) no está implementado todavía.
- Los conectores solo van en caras planas. Las caras curvas de los anillos radiales se pegan sin conector.
- Falta la cola de milano, que necesita definir una dirección de montaje.
- Falta elegir la mejor orientación de impresión de cada pieza (por voladizos y soportes).
- **Vaciado:** la pared mínima depende del tamaño del modelo (tope de 6 M de celdas). Para paredes finas en modelos muy grandes haría falta vaciar por zonas o una resolución adaptativa.
- En piezas huecas los números van en una pequeña placa junto a la pared; si no cabe, la pieza queda sin número (el resumen lo indica).
- Con camas muy pequeñas y modelos grandes, la búsqueda modular puede tardar decenas de segundos. Bajar el *ancho del haz* la acelera.

## Tecnologías
[Vite](https://vite.dev) · [Three.js](https://threejs.org) · [Manifold](https://github.com/elalish/manifold) (WASM) · [fflate](https://github.com/101arrowz/fflate)
