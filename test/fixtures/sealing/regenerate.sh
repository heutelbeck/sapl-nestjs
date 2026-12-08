#!/usr/bin/env bash
# Regenerate the sealing test fixtures with the CLI of the SAPL Node image.
# Output: recipient.jwk and recipient.pub.jwk, an X25519 key pair that exists
# for these tests only, and secrets.java-sealed.json, the secrets of
# secrets.json sealed to that key by the Java engine. The tests open the Java
# tokens and the tokens of this client with recipient.jwk, and the SAPL Node
# container of the integration tests holds recipient.jwk in its keyring.

set -euo pipefail
cd "$(dirname "$0")"

IMAGE="${SAPL_NODE_IMAGE:-ghcr.io/heutelbeck/sapl-node:5.0.0-SNAPSHOT}"
AS_CALLER="$(id -u):$(id -g)"

docker run --rm --user "$AS_CALLER" -v "$PWD:/fixtures" "$IMAGE" bundle keygen-secrets --force -o /fixtures/recipient > /dev/null
chmod 644 recipient.jwk
# The launcher of the image prints to standard output as well. The sealed secrets are the one line of JSON.
docker run --rm -i --user "$AS_CALLER" -v "$PWD:/fixtures:ro" "$IMAGE" secrets seal --seal-to /fixtures/recipient.pub.jwk < secrets.json | grep '^{' > secrets.java-sealed.json

echo "Regenerated the sealing fixtures."
