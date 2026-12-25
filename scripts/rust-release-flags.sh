# Sourced from the Engine and optional Linux Vault package scripts.
# Keep developer accounts and absolute build paths out of distributed binaries.
export CARGO_ENCODED_RUSTFLAGS="$(python3 - "$repo_root" <<'FLAGS'
import os, sys
from pathlib import Path
existing = os.environ.get('CARGO_ENCODED_RUSTFLAGS')
flags = existing.split('\x1f') if existing else os.environ.get('RUSTFLAGS', '').split()
flags += ['--remap-path-prefix=' + sys.argv[1] + '=.',
          '--remap-path-prefix=' + os.environ.get('CARGO_HOME', str(Path.home() / '.cargo')) + '=cargo-registry',
          '--remap-path-prefix=' + str(Path.home()) + '=builder']
print('\x1f'.join(flags), end='')
FLAGS
)"
