#!/usr/bin/env bash
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.
#
# Prepare the l10n base directory for a localized GraphPost O365 build
# (`./mach build installers-<locale>`).
#
# `mach` only checks out firefox-l10n into the l10n base directory; the
# Thunderbird strings (mail/, calendar/, chat/) are missing and get replaced
# by empty stub files. This script:
#   1. fetches thunderbird-l10n at the revision pinned in
#      mail/locales/l10n-changesets.json and copies <locale>/{mail,calendar,chat}
#      into the l10n base directory, and
#   2. merges our own translations from l10n/<locale>/ on top, adding only
#      message IDs that are not already present (safe to run repeatedly).
#
# Usage (from the mozilla-central top directory, after `./mach build`):
#   comm/mail/branding/graphpost/prepare-l10n.sh de [L10NBASEDIR]
#   ./mach build installers-de
#
# L10NBASEDIR defaults to ~/.mozbuild/l10n-central, mach's default. Run
# `./mach build installers-<locale>` once first if that directory does not
# exist yet, so mach can create the firefox-l10n checkout.

set -euo pipefail

LOCALE="${1:?usage: $0 <locale> [L10NBASEDIR]}"
L10N_BASE="${2:-$HOME/.mozbuild/l10n-central}"
BRANDING_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMM_DIR="$(cd "$BRANDING_DIR/../../.." && pwd)"
TB_L10N="${TB_L10N_CHECKOUT:-$HOME/.mozbuild/thunderbird-l10n}"

if [ ! -d "$L10N_BASE/$LOCALE" ]; then
  echo "error: $L10N_BASE/$LOCALE not found; run './mach build installers-$LOCALE' once first." >&2
  exit 1
fi

REV="$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]]["revision"])' \
  "$COMM_DIR/mail/locales/l10n-changesets.json" "$LOCALE")"
echo "thunderbird-l10n revision for $LOCALE: $REV"

if [ ! -d "$TB_L10N/.git" ]; then
  git clone -q --filter=blob:none --no-checkout https://github.com/thunderbird/thunderbird-l10n.git "$TB_L10N"
fi
git -C "$TB_L10N" fetch -q origin "$REV"
git -C "$TB_L10N" checkout -q "$REV" -- "$LOCALE/mail" "$LOCALE/calendar" "$LOCALE/chat"

for part in mail calendar chat; do
  rm -rf "${L10N_BASE:?}/$LOCALE/$part"
  cp -r "$TB_L10N/$LOCALE/$part" "$L10N_BASE/$LOCALE/$part"
done
echo "copied Thunderbird strings into $L10N_BASE/$LOCALE"

# Merge our own Fluent strings, skipping IDs the target already defines.
OVERLAY="$BRANDING_DIR/l10n/$LOCALE"
if [ -d "$OVERLAY" ]; then
  python3 -I - "$OVERLAY" "$L10N_BASE/$LOCALE" <<'PY'
import pathlib, re, sys

overlay, target = map(pathlib.Path, sys.argv[1:3])
msg_start = re.compile(r"^(-?[a-zA-Z][\w-]*)\s*=")

def messages(text):
    """Split Fluent text into (id, block) pairs, ignoring comments."""
    out, cur_id, cur = [], None, []
    for line in text.splitlines():
        m = msg_start.match(line)
        if m:
            if cur_id:
                out.append((cur_id, "\n".join(cur).rstrip()))
            cur_id, cur = m.group(1), [line]
        elif cur_id and (line.startswith((" ", "\t")) or not line.strip()):
            cur.append(line)
        else:
            if cur_id:
                out.append((cur_id, "\n".join(cur).rstrip()))
            cur_id, cur = None, []
    if cur_id:
        out.append((cur_id, "\n".join(cur).rstrip()))
    return out

for src in sorted(overlay.rglob("*.ftl")):
    dst = target / src.relative_to(overlay)
    existing = dst.read_text(encoding="utf-8") if dst.exists() else ""
    known = {mid for mid, _ in messages(existing)}
    new = [blk for mid, blk in messages(src.read_text(encoding="utf-8")) if mid not in known]
    if new:
        dst.parent.mkdir(parents=True, exist_ok=True)
        sep = "" if not existing or existing.endswith("\n") else "\n"
        dst.write_text(existing + sep + "\n" + "\n".join(new) + "\n", encoding="utf-8")
    print(f"{dst.relative_to(target)}: {len(new)} message(s) added")
PY
fi
