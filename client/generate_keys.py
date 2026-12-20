#!/usr/bin/env python3
"""Generate an Ed25519 keypair for the CheckMeIn kiosk client.

Run once on the Pi. Writes client.key (private) and prints the public key
in hex so you can paste it into the backend's environment config.
"""

import os
import sys
from nacl.signing import SigningKey

def main():
    key = SigningKey.generate()

    key_path = "client.key"
    # Created 0600 so no other user on the Pi can read the seed, even for a moment.
    try:
        fd = os.open(key_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        sys.exit(f"{key_path} already exists; refusing to overwrite it")
    with os.fdopen(fd, "wb") as f:
        f.write(bytes(key))
    print(f"Private key written to {key_path}")
    print(f"  (keep this file on the Pi, NEVER commit it)")
    print()

    # Print public key for the backend
    pubkey_hex = key.verify_key.encode().hex()
    print(f"Public key (hex): {pubkey_hex}")
    print(f"  → Set this as KIOSK_PUBLIC_KEY in the backend .env")

if __name__ == "__main__":
    main()
