// Guarda la instancia del módulo WASM de Manifold para que todo el motor la use.
// El motor no depende de Vite ni del navegador: funciona igual en un Web Worker y en Node (tests).
let wasm = null;

export function setWasm(w) {
  wasm = w;
}

export function M() {
  if (!wasm) throw new Error('Manifold WASM no inicializado');
  return wasm;
}

/** Libera memoria WASM de varios objetos (Manifold / CrossSection) sin fallar. */
export function free(...objs) {
  for (const o of objs.flat()) {
    try { o?.delete?.(); } catch { /* ya liberado */ }
  }
}
