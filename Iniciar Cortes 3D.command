#!/bin/bash
# Doble clic para abrir Cortes 3D en macOS.
# La primera vez instala lo necesario (requiere internet); luego abre la app en el navegador.
# Para cerrar la app, cierra esta ventana de Terminal (o pulsa Ctrl+C).

cd "$(dirname "$0")" || exit 1
echo "=== Cortes 3D ==="

# Node.js en las rutas habituales (Homebrew, instalador oficial, nvm)
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.nvm/versions/node/$(ls "$HOME/.nvm/versions/node" 2>/dev/null | sort -V | tail -1)/bin:$PATH"

if ! command -v node >/dev/null 2>&1; then
  echo ""
  echo "No se encontró Node.js. Instala la versión LTS desde https://nodejs.org y vuelve a abrir este archivo."
  open "https://nodejs.org/es/download"
  read -r -p "Pulsa Enter para cerrar..."
  exit 1
fi

# Vite necesita Node 20.19+ o 22.12+
if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=12)||(a===20&&b>=19)?0:1)'; then
  echo ""
  echo "Tu Node.js es $(node -v) y hace falta 20.19 o superior. Instala la versión LTS desde https://nodejs.org"
  open "https://nodejs.org/es/download"
  read -r -p "Pulsa Enter para cerrar..."
  exit 1
fi

if [ ! -d node_modules ]; then
  echo "Primera vez: instalando dependencias (puede tardar un minuto)..."
  if ! npm install; then
    echo "No se pudieron instalar las dependencias. Revisa tu conexión a internet."
    read -r -p "Pulsa Enter para cerrar..."
    exit 1
  fi
fi

echo ""
echo "Abriendo Cortes 3D en el navegador..."
echo "Deja esta ventana abierta mientras usas la app. Para cerrarla: Ctrl+C o cierra la ventana."
echo ""
npx vite --open
