#!/usr/bin/env bash
# Build the Pixel APK. Pass --reuse-frontend only when the web app is unchanged.
set -euo pipefail
cd "$(dirname "$0")/../apps/readest-app"

export ANDROID_HOME="${ANDROID_HOME:-$HOME/Android/Sdk}"
export NDK_HOME="${NDK_HOME:-$ANDROID_HOME/ndk/29.0.14206865}"
export JAVA_HOME="${JAVA_HOME:-$HOME/.jdks/temurin-17}"
export PATH="$HOME/.rustup/toolchains/stable-x86_64-unknown-linux-gnu/bin:$JAVA_HOME/bin:$PATH"
# Keep host -march=native flags out of the ARM build and Cargo cache keys.
export CFLAGS=-fPIC CXXFLAGS=-fPIC RUSTFLAGS=""
export CARGO_BUILD_JOBS="${CARGO_BUILD_JOBS:-5}"
export ORG_GRADLE_PROJECT_readestFork=true

case "$*" in
  "")
    pnpm build
    SENTRY_AUTH_TOKEN="" pnpm upload-sourcemaps
    ;;
  --reuse-frontend)
    if [[ ! -f out/index.html ]]; then
      echo "Run without --reuse-frontend first." >&2
      exit 1
    fi
    ;;
  *)
    echo "Usage: $0 [--reuse-frontend]" >&2
    exit 1
    ;;
esac

# Keep TAURI_CONFIG identical on both paths. Cargo tracks the embedded out/ files.
pnpm tauri android build -t aarch64 --apk -c '{"build":{"beforeBuildCommand":""}}'
