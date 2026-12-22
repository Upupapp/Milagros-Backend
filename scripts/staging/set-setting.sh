#!/usr/bin/env bash
# Puts one setting into the staging settings file that deploy.sh applies (22 Dec 2026), without showing the value:
#
#   set-setting.sh NAME            # asks for the value; typing or pasting is not shown
#   echo value | set-setting.sh NAME
#
# The file is mode 600 and only ever holds NAME=value lines; the value is never printed or logged. A setting takes effect
# at the next deploy of a new commit (deploy.sh does nothing when that commit is already live).
set -euo pipefail
FILE="${SETTINGS_FILE:-/opt/milagros/staging-settings.env}"
NAME="${1:-}"
[[ "$NAME" =~ ^[A-Z_][A-Z0-9_]*$ ]] || { echo "usage: set-setting.sh NAME (capital letters, digits and _)" >&2; exit 2; }
if [[ -t 0 ]]; then read -r -s -p "Value for $NAME (not shown): " VALUE; echo; else IFS= read -r VALUE || true; fi
VALUE="${VALUE%$'\r'}"
[[ -n "$VALUE" ]] || { echo "No value given; nothing changed." >&2; exit 1; }
umask 077
touch "$FILE"; chmod 600 "$FILE"
{ grep -v -E "^${NAME}=" "$FILE" || true; printf '%s=%s\n' "$NAME" "$VALUE"; } >"$FILE.tmp"
mv "$FILE.tmp" "$FILE"
echo "$NAME saved (${#VALUE} characters) in $FILE. It takes effect at the next deploy."
