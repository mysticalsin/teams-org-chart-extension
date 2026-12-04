#!/bin/bash
# ===========================================================================
#  macOS shortcut: DOUBLE-CLICK this file and it does everything.
#
#  Written for people who do not program. It installs whatever is missing
#  (Node.js and Chrome), downloads the dependencies and opens the app.
#
#  When something cannot be solved automatically, it stops and shows the
#  manual step, instead of failing with a technical message.
# ===========================================================================

cd "$(dirname "$0")" || exit 1

echo ""
echo "  ==============================================="
echo "     TEAMS ORG CHART"
echo "  ==============================================="
echo ""

finish() {
  echo ""
  read -r -p "  Press Enter to close this window."
  exit "${1:-0}"
}

stop_with() {
  echo ""
  echo "  [STOP] $1"
  echo ""
  shift
  for line in "$@"; do echo "  $line"; done
  finish 1
}

# --------------------------------------------------------------------------
#  A previous run that was left open still holds port 4173, and the new one
#  dies with "address already in use". Whoever receives the updated tool has
#  no way to guess that, so we close the old one here.
#
#  Target: ONLY a process that listens on the port, and only if it is a node
#  process. We cannot tell whether that node process is this app or some other
#  Node program using port 4173; the check is "a Node process on port 4173",
#  nothing stronger. Killing by name (pkill node) would take down every other
#  Node program on the machine as well.
#
#  The port is the server's default. Whoever changes it with PORT must adjust
#  it here.
# --------------------------------------------------------------------------
port_is_free() {
  ! lsof -ti tcp:4173 -sTCP:LISTEN > /dev/null 2>&1
}

stop_previous_run() {
  local pids pid
  pids=$(lsof -ti tcp:4173 -sTCP:LISTEN 2> /dev/null)
  [ -z "$pids" ] && return 0

  for pid in $pids; do
    if ! ps -p "$pid" -o comm= 2> /dev/null | grep -qi node; then
      stop_with "Port 4173 is in use by a program that is not Node." \
        "I did not close it myself: it could take down something of yours" \
        "that is running." \
        "" \
        "To find out which program it is, run this in Terminal:" \
        "  lsof -i tcp:4173"
    fi
  done

  echo "        A Node process was listening on port 4173. Closing it..."
  # TERM, not KILL: the server has a clean shutdown that closes its own
  # Chrome before exiting.
  kill $pids 2> /dev/null

  # And if Chrome was orphaned by a previous run, it keeps the profile locked
  # and the new crawl cannot open the browser. It is identified by the
  # profile directory, so it never hits the personal Chrome of whoever is
  # using the machine.
  pkill -f "user-data-dir=$PWD/.session" 2> /dev/null

  for _ in 1 2 3 4 5 6 7 8 9 10; do
    port_is_free && return 0
    sleep 0.5
  done

  # It did not exit politely: now without asking nicely.
  kill -9 $(lsof -ti tcp:4173 -sTCP:LISTEN 2> /dev/null) 2> /dev/null
  sleep 1
}

# --------------------------------------------------------------------------
#  STEP 0 - Can this folder be used?
#  If it came from a ZIP opened directly or from a read-only disk, nothing
#  else works, and the native error explains nothing.
# --------------------------------------------------------------------------
if ! touch ._write_test 2> /dev/null; then
  stop_with "This folder does not accept writes." \
    "It is probably still inside the ZIP file, or was opened from a" \
    "protected location." \
    "" \
    "Do this:" \
    "  1. Close this window" \
    "  2. Drag the folder to the Desktop" \
    "  3. Click here again, in the Desktop copy"
fi
rm -f ._write_test

# --------------------------------------------------------------------------
#  STEP 1 - Node.js
# --------------------------------------------------------------------------
echo "  [1/4] Looking for Node.js..."

# A double-click opens a shell without the full PATH, so the places where
# Node usually lives are added by hand before looking.
export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"

# Prints the version (for example v24.11.0) of the newest LTS release in the
# nodejs.org dist index, read from stdin. index.json lists releases newest
# first, one object per entry, and "lts" is false for the non-LTS ones and a
# codename (for example "Krypton") for the LTS ones, so the first entry whose
# "lts" is not false is the current LTS line. tr puts each object on its own
# line first, so this also works if the index ever comes as one long line.
newest_lts_version() {
  tr '{' '\n' | grep '"lts":"' | head -1 | sed -n 's/.*"version":"\(v[0-9][0-9.]*\)".*/\1/p'
}

install_node() {
  if command -v brew > /dev/null 2>&1; then
    echo "        Installing through Homebrew..."
    echo ""
    brew install node && return 0
  fi

  # No Homebrew: download the official installer. It is universal (Intel and
  # Apple Silicon in the same package), so there is nothing to choose. The
  # version is the current LTS line, read from the dist index, the same
  # channel the Windows launcher gets from winget (OpenJS.NodeJS.LTS).
  echo "        Downloading the official Node.js installer..."
  local version file temp
  version=$(curl -fsSL "https://nodejs.org/dist/index.json" 2> /dev/null | newest_lts_version)
  [ -z "$version" ] && return 1
  file="node-$version.pkg"

  temp="/tmp/$file"
  curl -fsSL -o "$temp" "https://nodejs.org/dist/$version/$file" || return 1

  echo ""
  echo "        I am going to install it. The Mac will ask for your user PASSWORD."
  echo "        Type it and press Enter - the password does not show on screen, that is normal."
  echo ""
  sudo installer -pkg "$temp" -target / || return 1
  rm -f "$temp"
  return 0
}

if ! command -v node > /dev/null 2>&1; then
  echo "        Not found. I will try to install it for you."
  echo ""
  install_node
  export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"
fi

if ! command -v node > /dev/null 2>&1; then
  stop_with "I could not install Node.js automatically." \
    "Install it by hand, it takes 2 minutes:" \
    "" \
    "  1. Open https://nodejs.org" \
    "  2. Click the button on the LEFT (the one that says \"LTS\")" \
    "  3. Install it like any program, clicking through to the end" \
    "  4. CLOSE this window and click this file again" \
    "" \
    "If the company blocks the installation, ask IT support:" \
    "  \"I need Node.js LTS installed\""
fi

NODE_MAJOR=$(node -p "process.versions.node" 2> /dev/null | cut -d. -f1)
if [ -z "$NODE_MAJOR" ] || [ "$NODE_MAJOR" -lt 20 ]; then
  stop_with "The installed Node.js is too old (version ${NODE_MAJOR:-unknown})." \
    "The app needs version 20 or higher." \
    "" \
    "  1. Open https://nodejs.org" \
    "  2. Download the LTS version and install it over the current one" \
    "  3. CLOSE this window and click this file again"
fi
echo "        OK - Node.js $(node -p 'process.versions.node')"
# The tool's version, now that there is a node to read it. It is shown on
# screen because each person on the team runs the copy of the ZIP they
# downloaded: without the number in view, "it does not happen here" and "it
# happens here" cannot be compared.
VERSION=$(node src/version.js 2> /dev/null)
echo ""

# --------------------------------------------------------------------------
#  STEP 2 - Google Chrome
#
#  The tool uses the Chrome the machine already has, on purpose: that way it
#  does not download a separate 300 MB browser.
# --------------------------------------------------------------------------
echo "  [2/4] Looking for Google Chrome..."

has_chrome() {
  [ -d "/Applications/Google Chrome.app" ] || [ -d "$HOME/Applications/Google Chrome.app" ]
}

if ! has_chrome; then
  echo "        Not found. I will try to install it for you."
  echo ""
  if command -v brew > /dev/null 2>&1; then
    brew install --cask google-chrome
  fi
fi

if ! has_chrome; then
  stop_with "I could not install Google Chrome automatically." \
    "The tool needs Chrome to open Teams." \
    "" \
    "  1. Open https://www.google.com/chrome/" \
    "  2. Download and install it" \
    "  3. CLOSE this window and click this file again"
fi
echo "        OK - Chrome found"
echo ""

# --------------------------------------------------------------------------
#  STEP 3 - Project dependencies
# --------------------------------------------------------------------------
echo "  [3/4] Checking the dependencies..."
if [ -d node_modules/playwright ]; then
  echo "        OK - already installed"
else
  echo "        First run: downloading. It takes 1 or 2 minutes."
  echo ""
  if ! npm install --no-fund --no-audit; then
    stop_with "Installing the dependencies failed." \
      "It is almost always one of these causes:" \
      "  - no internet right now" \
      "  - the company network blocks the npm repository" \
      "" \
      "Try again. If it keeps failing, send this whole window to whoever" \
      "gave you the tool - the message above says the exact reason."
  fi
fi
echo ""

# --------------------------------------------------------------------------
#  STEP 4 - Start the app
# --------------------------------------------------------------------------
echo "  [4/4] Opening the app in the browser..."
stop_previous_run
echo ""
echo "  ==============================================="
echo "     Teams Org Chart ${VERSION:-(unknown version)}"
echo ""
echo "     If the browser does not open by itself, use:"
echo "     http://localhost:4173"
echo ""
echo "     To QUIT: close this window."
echo "  ==============================================="
echo ""

npm start

echo ""
echo "  The app has been closed."
finish 0
