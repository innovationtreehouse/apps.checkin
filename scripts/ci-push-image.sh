#!/usr/bin/env bash
# Push each image, retrying: ghcr.io intermittently rejects a push with
# "unknown blob". A retry skips the layers the registry already holds.
# Usage: ci-push-image.sh <image>...
# PUSH_RETRY_DELAYS sets the seconds waited before each retry.
set -euo pipefail

read -ra delays <<<"${PUSH_RETRY_DELAYS:-5 15 30 60 60}"

for image in "$@"; do
  for delay in "${delays[@]}" none; do
    docker push "$image" && break
    if [ "$delay" = none ]; then
      echo "::error::push of $image failed after $((${#delays[@]} + 1)) attempts"
      exit 1
    fi
    echo "::warning::push of $image failed; retrying in ${delay}s"
    sleep "$delay"
  done
done
