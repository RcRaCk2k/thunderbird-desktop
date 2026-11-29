#!/bin/sh
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.
#
# Registers GraphPost O365 with the desktop for the current user: installs a
# launcher (application menu entry) and the application icon, so that the
# taskbar shows the right icon (on Wayland, desktops otherwise fall back to a
# generic icon because no .desktop file matches the app_id "graphposto365").
#
# Usage, from the unpacked application directory:
#   sh graphposto365-install.sh              install / update
#   sh graphposto365-install.sh --uninstall  remove launcher and icons
#
# Run it again after moving the application directory.

set -eu

APP_ID=graphposto365
INSTALL_DIR=$(cd "$(dirname "$0")" && pwd)
DATA_HOME=${XDG_DATA_HOME:-$HOME/.local/share}
APPS_DIR=$DATA_HOME/applications
ICON_DIR=$DATA_HOME/icons/hicolor
SIZES="16 22 24 32 48 64 128 256"

refresh_caches() {
  command -v update-desktop-database >/dev/null 2>&1 &&
    update-desktop-database -q "$APPS_DIR" 2>/dev/null || true
  command -v gtk-update-icon-cache >/dev/null 2>&1 &&
    gtk-update-icon-cache -q -t "$ICON_DIR" 2>/dev/null || true
  for k in kbuildsycoca6 kbuildsycoca5; do
    if command -v "$k" >/dev/null 2>&1; then
      "$k" >/dev/null 2>&1 || true
      break
    fi
  done
}

if [ "${1:-}" = "--uninstall" ]; then
  rm -f "$APPS_DIR/$APP_ID.desktop"
  for s in $SIZES; do
    rm -f "$ICON_DIR/${s}x${s}/apps/$APP_ID.png"
  done
  refresh_caches
  echo "GraphPost O365 launcher and icons removed."
  exit 0
fi

if [ ! -x "$INSTALL_DIR/thunderbird" ] || [ ! -f "$INSTALL_DIR/$APP_ID.desktop.in" ]; then
  echo "error: run this script from the unpacked GraphPost O365 directory." >&2
  exit 1
fi

for s in $SIZES; do
  src="$INSTALL_DIR/chrome/icons/default/default$s.png"
  [ -f "$src" ] || continue
  mkdir -p "$ICON_DIR/${s}x${s}/apps"
  cp "$src" "$ICON_DIR/${s}x${s}/apps/$APP_ID.png"
done

mkdir -p "$APPS_DIR"
# Escape characters that are special in the sed replacement.
escaped_dir=$(printf '%s' "$INSTALL_DIR" | sed 's/[\\&|]/\\&/g')
sed "s|@INSTALL_DIR@|$escaped_dir|g" "$INSTALL_DIR/$APP_ID.desktop.in" \
  > "$APPS_DIR/$APP_ID.desktop"

refresh_caches
echo "GraphPost O365 registered: $APPS_DIR/$APP_ID.desktop"
echo "Restart GraphPost O365 if it is running to update its taskbar icon."
