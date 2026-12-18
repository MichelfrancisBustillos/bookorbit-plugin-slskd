#!/usr/bin/env bash
# Sign plugin/index.mjs and write updates/slskd.json. Bump VERSION in the plugin first (BookOrbit only installs newer versions).
# Needs the vault-encrypted signing key on the BookOrbit host (CT 104): /home/michel/.bookorbit-plugin-signing/
set -euo pipefail
cd "$(dirname "$0")/.."
LC_ALL=C.UTF-8 ansible-vault view --vault-password-file "${VAULT_PASS:-/home/michel/.vault_pass.txt}" "${KEY_VAULT:-/home/michel/.bookorbit-plugin-signing/signing.key.vault}" \
  | docker run --rm -i -v "$PWD":/w -w /w node:22-alpine node scripts/sign.mjs slskd plugin/index.mjs MichelfrancisBustillos/bookorbit-plugin-slskd
