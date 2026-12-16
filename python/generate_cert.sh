#!/usr/bin/env bash
# Generate a self-signed client certificate for local DTLS-CoAP access to
# Samsung appliances. No network, no Samsung account: the appliance authorizes
# by the subject UUID below, which its factory ACL already grants access to.
# This mirrors the self-signed path of smartthings-local's setup_cert.py.
set -euo pipefail

UUID="${UUID:-ab0b0ac4-aae9-4958-a04d-8ec36fe1b2f9}"
OUT="${OUT_DIR:-$(cd "$(dirname "$0")" && pwd)/certs}"
mkdir -p "$OUT"

EXT="$OUT/ext.cnf"
cat > "$EXT" <<EOF
basicConstraints = CA:FALSE
keyUsage = digitalSignature, keyEncipherment
extendedKeyUsage = clientAuth, serverAuth
subjectAltName = @alt_names

[alt_names]
URI.1 = urn:uuid:$UUID
URI.2 = uri:uuid:$UUID
URI.3 = uuid:$UUID
DNS.1 = $UUID
EOF

openssl genrsa -out "$OUT/client.key" 2048
chmod 600 "$OUT/client.key"
openssl req -new -key "$OUT/client.key" -out "$OUT/client.csr" \
  -subj "/OU=uuid:$UUID/CN=urn:uuid:$UUID"
openssl x509 -req -in "$OUT/client.csr" -signkey "$OUT/client.key" \
  -out "$OUT/client.pem" -days 3650 -extfile "$EXT" -sha256
cp "$OUT/client.pem" "$OUT/client_fullchain.pem"

echo "Wrote $OUT/client_fullchain.pem and $OUT/client.key"
