@echo off
rem Doble clic para abrir Cortes 3D en Windows.
rem La primera vez instala lo necesario (requiere internet); luego abre la app en el navegador.
rem Para cerrar la app, cierra esta ventana (o pulsa Ctrl+C).

chcp 65001 >nul
cd /d "%~dp0"
title Cortes 3D
echo === Cortes 3D ===

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo No se encontro Node.js. Instala la version LTS desde https://nodejs.org y vuelve a abrir este archivo.
  start "" "https://nodejs.org/es/download"
  pause
  exit /b 1
)

rem Vite necesita Node 20.19+ o 22.12+
node -e "const [a,b]=process.versions.node.split('.').map(Number); process.exit(a>22||(a===22&&b>=12)||(a===20&&b>=19)?0:1)"
if errorlevel 1 (
  echo.
  for /f %%v in ('node -v') do echo Tu Node.js es %%v y hace falta 20.19 o superior. Instala la version LTS desde https://nodejs.org
  start "" "https://nodejs.org/es/download"
  pause
  exit /b 1
)

if not exist "node_modules\" (
  echo Primera vez: instalando dependencias, puede tardar un minuto...
  call npm install
  if errorlevel 1 (
    echo No se pudieron instalar las dependencias. Revisa tu conexion a internet.
    pause
    exit /b 1
  )
)

echo.
echo Abriendo Cortes 3D en el navegador...
echo Deja esta ventana abierta mientras usas la app. Para cerrarla: Ctrl+C o cierra la ventana.
echo.
call npx vite --open
pause
