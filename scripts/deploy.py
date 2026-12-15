#!/usr/bin/env python3
"""Deploy Ilqar Hub with the Cloudflare connector credential (never quoted)."""
import os, pathlib, subprocess, sys
sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import dynamic_credential_entry
entry = dynamic_credential_entry("custom.cloudflare", "access_token")
env = dict(os.environ)
env["CLOUDFLARE_API_TOKEN"] = str(entry["surrogate"]).strip()
env["CLOUDFLARE_ACCOUNT_ID"] = "8690d4c551ae5acc33c40cb372638555"
p = subprocess.run(["npx", "wrangler", "deploy"], cwd=pathlib.Path(__file__).resolve().parent.parent,
                   env=env, text=True, capture_output=True, timeout=300)
print(p.stdout[-2000:]); print(p.stderr[-1000:], file=sys.stderr)
raise SystemExit(p.returncode)
