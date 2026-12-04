@echo off
setlocal enabledelayedexpansion
title Teams Org Chart
color 0F

REM ===========================================================================
REM  Windows shortcut: DOUBLE-CLICK this file and it does everything.
REM
REM  Written for people who do not program. It installs whatever is missing
REM  (Node.js and Chrome, through winget), downloads the dependencies and
REM  opens the app.
REM
REM  When something cannot be solved automatically -- winget blocked by
REM  policy, no administrator permission -- it stops and shows the manual
REM  step, instead of failing with a technical message.
REM ===========================================================================

cd /d "%~dp0"

echo.
echo   ===============================================
echo      TEAMS ORG CHART
echo   ===============================================
echo.

REM --------------------------------------------------------------------------
REM  STEP 0 - Was the folder really extracted?
REM
REM  Windows lets you "open" a ZIP without extracting it, and what runs comes
REM  from a temporary folder that does not accept writes. It is the number
REM  one error for people who receive a ZIP by e-mail, and the native message
REM  does not help at all.
REM --------------------------------------------------------------------------
echo "%~dp0" | findstr /i /c:"\AppData\Local\Temp\" >nul
if not errorlevel 1 goto ZIP_NOT_EXTRACTED

copy /y nul "_write_test.tmp" >nul 2>nul
if errorlevel 1 goto ZIP_NOT_EXTRACTED
del "_write_test.tmp" >nul 2>nul

REM --------------------------------------------------------------------------
REM  STEP 1 - Node.js
REM --------------------------------------------------------------------------
echo   [1/4] Looking for Node.js...
call :FIND_NODE
if defined NODE_OK goto NODE_READY

echo         Not found. I will try to install it for you.
echo.
call :INSTALL NodeJS "OpenJS.NodeJS.LTS"
call :FIND_NODE
if not defined NODE_OK goto MISSING_NODE

:NODE_READY
for /f "tokens=1 delims=." %%v in ('node -p "process.versions.node" 2^>nul') do set "NODE_MAJOR=%%v"
if not defined NODE_MAJOR goto MISSING_NODE
if !NODE_MAJOR! LSS 20 goto NODE_TOO_OLD
for /f %%v in ('node -p "process.versions.node" 2^>nul') do echo         OK - Node.js %%v
REM  The tool's version, now that there is a node to read it. It comes from a
REM  script of its own, and not from a node -p, because single quotes inside
REM  the for /f break the line in cmd -- and this file is the one that cannot
REM  be tested from the Mac.
set "VERSION=(unknown version)"
for /f %%v in ('node src\version.js 2^>nul') do set "VERSION=%%v"
echo.

REM --------------------------------------------------------------------------
REM  STEP 2 - Google Chrome
REM
REM  The tool uses the Chrome the machine already has, on purpose: that way it
REM  does not download a separate 300 MB browser and does not ask for an
REM  extra installation.
REM --------------------------------------------------------------------------
echo   [2/4] Looking for Google Chrome...
call :FIND_CHROME
if defined CHROME_OK goto CHROME_READY

echo         Not found. I will try to install it for you.
echo.
call :INSTALL Chrome "Google.Chrome"
call :FIND_CHROME
if not defined CHROME_OK goto MISSING_CHROME

:CHROME_READY
echo         OK - Chrome found
echo.

REM --------------------------------------------------------------------------
REM  STEP 3 - Project dependencies
REM --------------------------------------------------------------------------
echo   [3/4] Checking the dependencies...
if exist "node_modules\playwright" goto DEPS_READY

echo         First run: downloading. It takes 1 or 2 minutes.
echo.
call npm install --no-fund --no-audit
if errorlevel 1 goto NPM_FAILED
echo.
goto DEPS_OK

:DEPS_READY
echo         OK - already installed

:DEPS_OK
echo.

REM --------------------------------------------------------------------------
REM  STEP 4 - Start the app
REM --------------------------------------------------------------------------
echo   [4/4] Opening the app in the browser...

call :STOP_PREVIOUS_RUN
if defined PORT_TAKEN_BY_OTHER goto PORT_IN_USE

echo.
echo   ===============================================
echo      Teams Org Chart !VERSION!
echo.
echo      If the browser does not open by itself, use:
echo      http://localhost:4173
echo.
echo      To QUIT: close this window.
echo   ===============================================
echo.

call npm start
goto FINISH


REM ===========================================================================
REM  Subroutines
REM ===========================================================================

:FIND_NODE
REM Looks in the PATH and then in the places where the installer usually puts
REM it. The second case matters because, right after installing with winget,
REM the PATH of this window is still the old one -- it was opened before the
REM installation.
REM
REM No "if (...)" blocks here: %ProgramFiles(x86)% carries parentheses in its
REM own name, and inside a block they close the block too early. The path goes
REM as an argument to :TRY_FOLDER, which handles that.
set "NODE_OK="
where node >nul 2>nul && set "NODE_OK=1" && goto :eof
call :TRY_FOLDER "%ProgramFiles%\nodejs"
if defined NODE_OK goto :eof
call :TRY_FOLDER "%ProgramFiles(x86)%\nodejs"
if defined NODE_OK goto :eof
call :TRY_FOLDER "%LOCALAPPDATA%\Programs\nodejs"
goto :eof

:TRY_FOLDER
if not exist "%~1\node.exe" goto :eof
set "PATH=%~1;%PATH%"
set "NODE_OK=1"
goto :eof

:STOP_PREVIOUS_RUN
REM  A previous run that was left open still holds port 4173, and the new one
REM  dies with "address already in use". Whoever receives the updated tool has
REM  no way to guess that, so we close the old one here.
REM
REM  Target: ONLY the process that listens on the port, and only if its image
REM  is node.exe. We cannot tell whether that node.exe is this app or some
REM  other Node program using port 4173; the check is "a Node process on port
REM  4173", nothing stronger. Killing by name ("taskkill /im node.exe") would
REM  take down every other Node program on the machine as well -- including
REM  the work of whoever is using it.
REM
REM  The port is the server's default. Whoever changes it with PORT must adjust
REM  it here.
REM
REM  If for some reason this machine's netstat does not write "LISTENING",
REM  nothing is found and the routine simply does nothing -- it goes back to
REM  being what it was before. I preferred that risk to the opposite: a looser
REM  pattern could match the browser's connection to the server and order
REM  Chrome to be closed.
set "PORT_TAKEN_BY_OTHER="
set "PREVIOUS_PID="
for /f "tokens=5" %%p in ('netstat -ano 2^>nul ^| findstr /r /c:":4173 .*LISTENING"') do set "PREVIOUS_PID=%%p"
if not defined PREVIOUS_PID goto :eof

REM  Check that the owner of the port really is a node before closing it. A
REM  system PID, or any other program, is not ours to take down.
tasklist /fi "PID eq !PREVIOUS_PID!" /nh 2>nul | findstr /i "node.exe" >nul
if errorlevel 1 set "PORT_TAKEN_BY_OTHER=1"
if defined PORT_TAKEN_BY_OTHER goto :eof

echo         A Node process was listening on port 4173. Closing it...
REM  /T also closes the children: without it the Chrome opened by the old run
REM  survives and keeps the .session profile locked, trading one error for
REM  another.
taskkill /F /T /PID !PREVIOUS_PID! >nul 2>nul

REM  Windows takes a moment to release the port after the owner dies. The
REM  check goes in a subroutine on purpose: a pipe with redirection inside a
REM  "for (...)" block is one of the places where cmd gets lost.
for /l %%i in (1,1,10) do (
  call :CHECK_PORT
  if not defined PORT_IN_USE_NOW goto :eof
  ping -n 2 127.0.0.1 >nul
)
goto :eof

:CHECK_PORT
REM  The space after "4173" in the pattern is not decoration: without it, a
REM  port 41730 from another program would match and the tool would report a
REM  conflict for nothing.
set "PORT_IN_USE_NOW="
netstat -ano | findstr /r /c:":4173 .*LISTENING" >nul 2>nul && set "PORT_IN_USE_NOW=1"
goto :eof

:FIND_CHROME
set "CHROME_OK="
if exist "%ProgramFiles%\Google\Chrome\Application\chrome.exe" set "CHROME_OK=1"
if exist "%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe" set "CHROME_OK=1"
if exist "%LOCALAPPDATA%\Google\Chrome\Application\chrome.exe" set "CHROME_OK=1"
goto :eof

:INSTALL
REM  %1 = friendly name   %2 = package id in winget
where winget >nul 2>nul
if errorlevel 1 (
  echo         I cannot install it by myself: winget does not exist on this machine.
  goto :eof
)
echo         Installing %~1... a window asking for permission may appear.
echo         If it does, click YES and wait.
echo.
winget install -e --id %~2 --accept-source-agreements --accept-package-agreements --silent
echo.
goto :eof


REM ===========================================================================
REM  Exits with instructions instead of a technical error
REM ===========================================================================

:ZIP_NOT_EXTRACTED
color 0E
echo   [STOP] The folder is still inside the ZIP file.
echo.
echo   Windows lets you peek at the contents without extracting, but the
echo   program does not work that way.
echo.
echo   Do this:
echo     1. Close this window
echo     2. RIGHT-click the .zip file
echo     3. Choose "Extract All..." and confirm
echo     4. Go into the extracted folder and click here again
echo.
pause
exit /b 1

:MISSING_NODE
color 0E
echo.
echo   [STOP] I could not install Node.js automatically.
echo.
echo   Automatic installation is probably blocked on this machine.
echo   Install it by hand, it takes 2 minutes:
echo.
echo     1. Open https://nodejs.org
echo     2. Click the button on the LEFT ^(the one that says "LTS"^)
echo     3. Install it like any program, clicking through to the end
echo     4. CLOSE this window and click this file again
echo.
echo   If the company blocks the installation, ask IT support:
echo     "I need Node.js LTS installed"
echo.
pause
exit /b 1

:NODE_TOO_OLD
color 0E
echo.
echo   [STOP] The installed Node.js is too old ^(version !NODE_MAJOR!^).
echo   The app needs version 20 or higher.
echo.
echo     1. Open https://nodejs.org
echo     2. Download the LTS version and install it over the current one
echo     3. CLOSE this window and click this file again
echo.
pause
exit /b 1

:MISSING_CHROME
color 0E
echo.
echo   [STOP] I could not install Google Chrome automatically.
echo.
echo   The tool needs Chrome to open Teams.
echo.
echo     1. Open https://www.google.com/chrome/
echo     2. Download and install it
echo     3. CLOSE this window and click this file again
echo.
pause
exit /b 1

:PORT_IN_USE
color 0E
echo.
echo   [STOP] Port 4173 is in use by a program that is not Node.
echo.
echo   I did not close it myself, so as not to take down something of yours
echo   that is running.
echo.
echo   To find out which program it is, open Command Prompt and run:
echo     netstat -ano ^| findstr :4173
echo     tasklist /fi "PID eq NUMBER_THAT_APPEARED"
echo.
pause
exit /b 1

:NPM_FAILED
color 0E
echo.
echo   [STOP] Installing the dependencies failed.
echo.
echo   It is almost always one of these causes:
echo     - no internet right now
echo     - the company network blocks the npm repository
echo.
echo   Try again. If it keeps failing, send this whole window to whoever
echo   gave you the tool - the message above says the exact reason.
echo.
pause
exit /b 1

:FINISH
echo.
echo   The app has been closed.
pause
endlocal
