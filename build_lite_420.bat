@echo off
call "%~dp0build_lite.bat" --420 %*
exit /b %errorlevel%
