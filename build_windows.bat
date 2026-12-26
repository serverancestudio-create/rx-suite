@echo off
REM ============================================================
REM  RxSuite — Windows packaging script (run on Windows only)
REM ============================================================
REM Prerequisites:
REM   1. pip install -r requirements.txt
REM   2. (Optional) Place an icon file named icon.ico next to this script
REM
REM Recommended output: a folder  dist\RxSuite\
REM Deliver the whole folder to the client (zip it).

set ICON_ARG=
if exist "icon.ico" (
  set ICON_ARG=--icon=icon.ico
  echo Using icon.ico
) else if exist "Mahyar.ico" (
  set ICON_ARG=--icon=Mahyar.ico
  echo Using Mahyar.ico
) else (
  echo No icon.ico found — building without custom icon.
)

pyinstaller --noconfirm --windowed --name RxSuite %ICON_ARG% ^
  --add-data "templates;templates" ^
  --add-data "static;static" ^
  launcher.py

if errorlevel 1 (
  echo.
  echo Build FAILED.
  exit /b 1
)

echo.
echo ============================================================
echo  Done. Application is in:  dist\RxSuite\RxSuite.exe
echo ============================================================
echo Deliver the WHOLE dist\RxSuite folder to the client.
echo On first run the app creates its own "data" folder next to
echo the exe (database, templates, handwriting samples, etc.).
echo.
echo --- Alternative: single-file .exe ---
echo If you really need one single file, use:
echo.
echo   pyinstaller --noconfirm --windowed --onefile --name RxSuite %ICON_ARG% ^
echo     --add-data "templates;templates" ^
echo     --add-data "static;static" ^
echo     launcher.py
echo.
echo Trade-offs of --onefile:
echo   - Slower startup (unpacks every time)
echo   - Higher chance of false-positive antivirus flags
echo ============================================================
