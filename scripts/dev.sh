#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

if [[ ! -d backend/.venv ]]; then
  python3 -m venv backend/.venv
fi
source backend/.venv/bin/activate
python -m pip install -r backend/requirements.txt

if [[ ! -d node_modules ]]; then
  npm ci
fi
exec npm run dev
