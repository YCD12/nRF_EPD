@echo off
rem lite profile GCC build wrapper (Windows).
rem Reuses the Lite toolchain discovery for 7.5 and 4.2 inch builds.
rem
rem Usage: build_lite.bat [build|firmware|compile|clean|test|size|memory|info]
rem Default: build (host tests + firmware + size/memory).
setlocal EnableExtensions EnableDelayedExpansion
pushd "%~dp0" || exit /b 1

set "LITE_PROFILE=lite"
set "LITE_OUTPUT=_build_lite"
set "WRAPPER=build_lite.bat"
if /I "%~1"=="--420" (
    set "LITE_PROFILE=lite-420-ssd1619"
    set "LITE_OUTPUT=_build_lite_420"
    set "WRAPPER=build_lite_420.bat"
    shift
)

set "ACTION=%~1"
if "%ACTION%"=="" set "ACTION=build"
if not "%~1"=="" shift

set "MAKE_TARGET="
if /I "%ACTION%"=="build"    set "MAKE_TARGET=firmware"
if /I "%ACTION%"=="firmware" set "MAKE_TARGET=firmware"
if /I "%ACTION%"=="compile"  set "MAKE_TARGET=nrf52811_xxaa"
if /I "%ACTION%"=="clean"    set "MAKE_TARGET=clean"
if /I "%ACTION%"=="test"     set "MAKE_TARGET=host_test"
if /I "%ACTION%"=="size"     set "MAKE_TARGET=size"
if /I "%ACTION%"=="memory"   set "MAKE_TARGET=memory"
if /I "%ACTION%"=="info"     set "MAKE_TARGET=info"
if not defined MAKE_TARGET (
    echo Usage: %WRAPPER% [build^|firmware^|compile^|clean^|test^|size^|memory^|info] >&2
    popd
    exit /b 2
)

if "%LITE_PROFILE%"=="lite-420-ssd1619" (
    if "%MAKE_TARGET%"=="firmware" set "MAKE_TARGET=build_420"
    if "%MAKE_TARGET%"=="nrf52811_xxaa" set "MAKE_TARGET=release_420"
)

rem cmd's %* is not affected by shift; collect the remaining args explicitly so
rem the action word is not passed to make a second time (build+lite=="firmware
rem build" would run merge_full and require nrfutil).
set "MAKE_EXTRA="
:collect_lite_extra
if "%~1"=="" goto :lite_args_done
echo Extra make arguments are not accepted by the lite wrapper. >&2
popd
exit /b 2
:lite_args_done

rem ---- locate bundled Windows ARM GCC (same search as build.bat) ----
set "GCC_EXE="
for /f "delims=" %%F in ('dir /s /b /a-d "tools\windows_tools\gcc\arm-none-eabi-gcc.exe" 2^>nul') do (
    if not defined GCC_EXE set "GCC_EXE=%%~fF"
)
if not defined GCC_EXE (
    echo Error: Windows ARM GCC was not found below tools\windows_tools\gcc.
    popd
    exit /b 1
)
for %%F in ("%GCC_EXE%") do set "GCC_BIN=%%~dpF"
set "GCC_BIN=%GCC_BIN:\=/%"
set "SIZE_EXE=%GCC_BIN%arm-none-eabi-size.exe"

rem ---- locate GNU Make (Cygwin preferred, same as build.bat) ----
set "MAKE_EXE="
if exist "D:\cygwin64\bin\make.exe" set "MAKE_EXE=D:\cygwin64\bin\make.exe"
if not defined MAKE_EXE (
    for %%M in (mingw32-make.exe make.exe) do (
        if not defined MAKE_EXE (
            for /f "delims=" %%P in ('where %%M 2^>nul') do if not defined MAKE_EXE set "MAKE_EXE=%%P"
        )
    )
)
if not defined MAKE_EXE (
    echo Error: GNU Make was not found. Install GNU Make and add make.exe to PATH.
    popd
    exit /b 1
)

rem ---- host tests need Cygwin bash/gcc plus Python >= 3.10 ----
set "HOST_BASH=D:\cygwin64\bin\bash.exe"
if not exist "%HOST_BASH%" (
    echo Error: Cygwin Bash was not found at %HOST_BASH%.
    echo        Host tests mirror build.bat/build.sh and require Cygwin.
    popd
    exit /b 1
)
set "LITE_PYTHON="
for %%F in ("%HOST_BASH%") do set "HOST_BIN=%%~dpF"
for /f "delims=" %%P in ('where python.exe 2^>nul') do (
    if not defined LITE_PYTHON if /I not "%%~dpP"=="%HOST_BIN%" (
        if /I not "%%~dpP"=="%LOCALAPPDATA%\Microsoft\WindowsApps\" set "LITE_PYTHON=%%P"
    )
)
for %%P in (
    "%LOCALAPPDATA%\Programs\Python\Python314\python.exe"
    "%LOCALAPPDATA%\Programs\Python\Python313\python.exe"
    "%LOCALAPPDATA%\Programs\Python\Python312\python.exe"
    "%LOCALAPPDATA%\Programs\Python\Python311\python.exe"
    "%LOCALAPPDATA%\Programs\Python\Python310\python.exe"
) do if not defined LITE_PYTHON if exist %%P set "LITE_PYTHON=%%~P"
if not defined LITE_PYTHON (
    echo Error: Python ^>= 3.10 was not found; install it or add python.exe to PATH.
    popd
    exit /b 1
)
rem Do not export a HOST_PYTHON variable: tests/run_host_tests.sh treats it as a
rem command, and a Windows C:\... path is not executable from Cygwin Bash.
for %%F in ("%LITE_PYTHON%") do set "LITE_PYTHON_DIR=%%~dpF"
set "DFU_420_PYTHON=%LITE_PYTHON:\=/%"
set "PATH=D:\cygwin64\bin;%LITE_PYTHON_DIR%;%PATH%"

rem ---- D:/ form paths are required by the native GCC under Cygwin Make ----
set "PROJECT_ROOT=%CD%"
set "PROJECT_ROOT=%PROJECT_ROOT:\=/%"
set "SDK_ROOT=%PROJECT_ROOT%/SDK/17.1.0_ddde560"
set "TOOLS_ROOT=%PROJECT_ROOT%/tools"
if not defined BUILD_JOBS set "BUILD_JOBS=1"

echo =========================================
echo  Lite profile (%LITE_PROFILE%, target=%MAKE_TARGET%)
echo  GCC : %GCC_EXE%
echo  Make: %MAKE_EXE%
echo  Out : %LITE_OUTPUT%\nrf52811_xxaa.*
echo =========================================
"%MAKE_EXE%" -j%BUILD_JOBS% -f Makefile.nRF52_linux "PROFILE=%LITE_PROFILE%" "OUTPUT_DIRECTORY=%LITE_OUTPUT%" %MAKE_TARGET% ^
    "PROJ_DIR=%PROJECT_ROOT%" ^
    "SDK_ROOT=%SDK_ROOT%" ^
    "TOOLS_DIR=%TOOLS_ROOT%" ^
    "DFU_420_PYTHON=%DFU_420_PYTHON%" ^
    "GNU_INSTALL_ROOT=%GCC_BIN%" ^
    "MAKE=make.exe" ^
    "PASS_LINKER_INPUT_VIA_FILE=0"%MAKE_EXTRA%
set "EXIT_CODE=%errorlevel%"
popd
exit /b %EXIT_CODE%
