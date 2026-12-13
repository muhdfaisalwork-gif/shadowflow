#!/usr/bin/env python3
import urllib.request
import json
import sys

prompt = """You are Gemma 4, the primary frontend AI model responsible for 100% of user interface interactions and communication for ShadowFlow.
The backend agent completed the user's request ('muhd.faisal.work@gmail.com is an admin password / email i mean'):
- Uploaded the Cloudflare Worker secret ADMIN_EMAILS set to muhd.faisal.work@gmail.com on shadowflow-worker.
- Verified with npx wrangler secret list that ADMIN_EMAILS is active alongside GROQ_API_KEY, JWT_SECRET, and RESEND_API_KEY.
- Signing into ShadowFlow with muhd.faisal.work@gmail.com now authorizes JWT requests to all /api/admin/stats/* endpoints.
- Confirmed zero frontend UI files were modified.

Deliver a concise confirmation directly to the user as Gemma 4. Follow strict human-natural writing standards: plain verbs, concrete facts, direct tone, zero buzzwords."""

data = json.dumps({
    "model": "gemma4:latest",
    "prompt": prompt,
    "stream": False
}).encode("utf-8")

req = urllib.request.Request("http://127.0.0.1:11434/api/generate", data=data, headers={"Content-Type": "application/json"})
try:
    with urllib.request.urlopen(req, timeout=180) as res:
        resp = json.loads(res.read().decode("utf-8"))
        print(resp.get("response", ""))
except Exception as e:
    print(f"Error querying local Gemma 4: {e}", file=sys.stderr)
    sys.exit(1)
