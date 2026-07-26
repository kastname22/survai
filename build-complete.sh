#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

echo "[1/4] Installing root dependencies..."
npm install
echo "[2/4] Installing server dependencies..."
npm --prefix server install
echo "[3/4] Installing client dependencies..."
npm --prefix client install
echo "[4/4] Building server and client..."
npm --prefix server run build
npm --prefix client run build
echo "Build completed."
