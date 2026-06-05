#!/usr/bin/env python3
"""Quick single-shot probe of the image-edit endpoint.

Reads endpoint + API key from environment variables (see .env.example):
  - DESIGN_IMAGE_REMOTE_ENDPOINT  e.g. https://your-router/v1/chat/completions
                                  We strip the trailing path to derive the
                                  base URL for the openai SDK.
  - DESIGN_IMAGE_REMOTE_API_KEY   bearer token

Usage:
  python3 scripts/test_image_endpoints.py [model]
"""

import os
import sys
import time
import base64
import re
from pathlib import Path

from openai import OpenAI
from dotenv import load_dotenv

load_dotenv()

API_KEY = os.environ.get("DESIGN_IMAGE_REMOTE_API_KEY")
REMOTE_ENDPOINT = os.environ.get("DESIGN_IMAGE_REMOTE_ENDPOINT", "")
# Derive base URL by stripping any "/chat/completions" suffix; the openai SDK
# wants the "/v1/" root.
BASE_URL = re.sub(r"/chat/completions/?$", "/", REMOTE_ENDPOINT).rstrip("/") + "/"

REF_IMAGE = Path(__file__).resolve().parent.parent / "sii_logo.jpeg"
# Endpoint-probe artifacts live under outputs/_tests/endpoint-tests so they
# don't clutter the top-level outputs/ folder reserved for real runs.
OUT_DIR = (
    Path(__file__).resolve().parent.parent / "outputs" / "_tests" / "endpoint-tests"
)
OUT_DIR.mkdir(parents=True, exist_ok=True)

if not API_KEY:
    print("ERROR: DESIGN_IMAGE_REMOTE_API_KEY not set (see .env.example).")
    sys.exit(1)
if not REMOTE_ENDPOINT:
    print("ERROR: DESIGN_IMAGE_REMOTE_ENDPOINT not set (see .env.example).")
    sys.exit(1)

# Single model passed as CLI arg, default = gpt-image-2
MODEL = sys.argv[1] if len(sys.argv) > 1 else "gpt-image-2"
PROMPT = "Redesign this logo with a futuristic neon cyberpunk style."

client = OpenAI(api_key=API_KEY, base_url=BASE_URL, timeout=120.0)

print(f"model      : {MODEL}")
print(f"base_url   : {BASE_URL}")
print(f"reference  : {REF_IMAGE} (exists={REF_IMAGE.exists()})")
print(f"prompt     : {PROMPT}")
print("Calling images.edit ...", flush=True)

t0 = time.time()
try:
    with REF_IMAGE.open("rb") as fh:
        resp = client.images.edit(model=MODEL, image=fh, prompt=PROMPT)
    elapsed = time.time() - t0
    item = resp.data[0]
    b64 = getattr(item, "b64_json", None)
    url = getattr(item, "url", None)
    if b64:
        if "base64," in b64:
            b64 = b64.split("base64,", 1)[1]
        data = base64.b64decode(re.sub(r"[^A-Za-z0-9+/=]", "", b64))
        out = OUT_DIR / f"{MODEL}_edit.png"
        out.write_bytes(data)
        print(f"OK  ({elapsed:.1f}s)  saved {len(data)/1024:.1f} KB -> {out}")
    elif url:
        print(f"OK  ({elapsed:.1f}s)  url={url}")
    else:
        print(f"UNKNOWN response ({elapsed:.1f}s): {item}")
except Exception as e:
    elapsed = time.time() - t0
    print(f"FAIL ({elapsed:.1f}s)  {type(e).__name__}: {e}")
