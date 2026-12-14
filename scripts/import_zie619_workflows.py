#!/usr/bin/env python3
"""
Ingests all n8n workflow JSON files from https://github.com/Zie619/n8n-workflows.git
into static assets under public/templates/:
  - public/templates/n8n-index.json        (lightweight searchable catalog metadata)
  - public/templates/workflows/<id>.json   (minified individual n8n workflow JSONs)

Walks the full workflows/**/*.json tree directly (merged with docs/api/search-index.json
metadata where available) so zero workflows are missed.
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.request
import zipfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

REPO_URL = "https://github.com/Zie619/n8n-workflows.git"
ARCHIVE_ZIP_URL = "https://github.com/Zie619/n8n-workflows/archive/refs/heads/main.zip"
BASE_DIR = Path(__file__).resolve().parent.parent
PUBLIC_TEMPLATES_DIR = BASE_DIR / "public" / "templates"
WORKFLOWS_OUT_DIR = PUBLIC_TEMPLATES_DIR / "workflows"
INDEX_OUT_PATH = PUBLIC_TEMPLATES_DIR / "n8n-index.json"

SECRET_PATTERNS: List[Tuple[re.Pattern[str], str]] = [
    (re.compile(r"pplx-[A-Za-z0-9]{20,}"), "YOUR_PERPLEXITY_API_KEY"),
    (re.compile(r"apify_api_[A-Za-z0-9]{20,}"), "YOUR_APIFY_API_TOKEN"),
    (re.compile(r"sk-ant-[A-Za-z0-9_-]{20,}"), "YOUR_ANTHROPIC_API_KEY"),
    (re.compile(r"sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{24,}"), "YOUR_OPENAI_API_KEY"),
    (re.compile(r"(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}"), "YOUR_GITHUB_TOKEN"),
    (re.compile(r"xox[bpas]-[A-Za-z0-9-]{16,}"), "YOUR_SLACK_TOKEN"),
    (re.compile(r"AIza[0-9A-Za-z_-]{30,}"), "YOUR_GOOGLE_API_KEY"),
    (re.compile(r"AKIA[0-9A-Z]{16}"), "YOUR_AWS_ACCESS_KEY_ID"),
    (re.compile(r"Bearer\s+eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+"), "Bearer YOUR_JWT_TOKEN"),
    (re.compile(r"\b\d{8,11}:AA[A-Za-z0-9_-]{30,}\b"), "YOUR_TELEGRAM_BOT_TOKEN"),
    (re.compile(r"[sr]k_live_[A-Za-z0-9]{20,}"), "YOUR_STRIPE_KEY"),
]


def redact_secrets(value: Any) -> Any:
    if isinstance(value, str):
        out = value
        for rx, replacement in SECRET_PATTERNS:
            out = rx.sub(replacement, out)
        return out
    if isinstance(value, list):
        return [redact_secrets(item) for item in value]
    if isinstance(value, dict):
        return {k: redact_secrets(v) for k, v in value.items()}
    return value


def sanitize_id(raw: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9_-]+", "_", raw).strip("_")
    return cleaned or "workflow"


def derive_integrations_from_nodes(nodes: List[Dict[str, Any]]) -> List[str]:
    seen = set()
    integrations: List[str] = []
    skip_types = {
        "stickynote",
        "noop",
        "set",
        "if",
        "switch",
        "merge",
        "code",
        "function",
        "functionitem",
        "manualtrigger",
        "start",
        "executeworkflowtrigger",
        "wait",
        "splitinbatches",
        "splitout",
        "aggregate",
        "limit",
        "filter",
        "itemlists",
    }
    for n in nodes:
        if not isinstance(n, dict):
            continue
        ntype = str(n.get("type") or "").strip()
        if not ntype:
            continue
        short = ntype.split(".")[-1]
        if short.lower() in skip_types:
            continue
        pretty = re.sub(r"(Trigger|Tool|Chat|LmChat)$", "", short, flags=re.IGNORECASE)
        pretty = pretty[:1].upper() + pretty[1:] if pretty else short
        if pretty and pretty.lower() not in seen:
            seen.add(pretty.lower())
            integrations.append(pretty)
    return integrations[:12]


def infer_trigger_type(nodes: List[Dict[str, Any]]) -> str:
    types_lower = [str(n.get("type") or "").lower() for n in nodes if isinstance(n, dict)]
    has_webhook = any("webhook" in t for t in types_lower)
    has_schedule = any("cron" in t or "schedule" in t or "interval" in t for t in types_lower)
    has_manual = any("manualtrigger" in t or t.endswith(".start") for t in types_lower)
    trigger_count = sum(1 for t in types_lower if "trigger" in t or "webhook" in t or "cron" in t)
    if trigger_count > 1:
        return "Complex"
    if has_webhook:
        return "Webhook"
    if has_schedule:
        return "Scheduled"
    if has_manual:
        return "Manual"
    return "Complex" if len(nodes) >= 12 else "Manual"


def infer_complexity(node_count: int) -> str:
    if node_count >= 15:
        return "high"
    if node_count >= 6:
        return "medium"
    return "low"


def infer_category(folder_name: str, integrations: List[str], nodes: List[Dict[str, Any]]) -> str:
    hay = f"{folder_name} {' '.join(integrations)} " + " ".join(
        str(n.get("type") or "") for n in nodes if isinstance(n, dict)
    )
    hay_l = hay.lower()
    if any(k in hay_l for k in ("langchain", "openai", "anthropic", "gemini", "ollama", "agent", "llm", "mistral", "deepseek")):
        return "AI Agent Development"
    if any(k in hay_l for k in ("slack", "telegram", "discord", "whatsapp", "twilio", "mattermost", "teams")):
        return "Communication & Messaging"
    if any(k in hay_l for k in ("hubspot", "salesforce", "pipedrive", "gmail", "mailchimp", "zendesk", "crm", "brevo")):
        return "CRM & Sales"
    if any(k in hay_l for k in ("postgres", "supabase", "mysql", "mongodb", "airtable", "googlesheets", "notion", "redis", "snowflake")):
        return "Data Processing & Analysis"
    if any(k in hay_l for k in ("github", "gitlab", "docker", "aws", "cloudflare", "jira", "linear", "webhook", "ssh")):
        return "Technical Infrastructure & DevOps"
    if any(k in hay_l for k in ("shopify", "stripe", "woocommerce", "paypal", "invoice", "quickbooks")):
        return "E-commerce & Retail"
    if any(k in hay_l for k in ("googledrive", "dropbox", "onedrive", "box", "s3", "nextcloud")):
        return "Cloud Storage & File Management"
    if any(k in hay_l for k in ("twitter", "linkedin", "instagram", "youtube", "facebook", "reddit", "tiktok")):
        return "Social Media Management"
    if any(k in hay_l for k in ("scrape", "firecrawl", "apify", "crawl", "html", "rss")):
        return "Web Scraping & Data Extraction"
    return "Business Process Automation"


def humanize_filename(stem: str) -> str:
    cleaned = re.sub(r"^\d+_", "", stem)
    cleaned = cleaned.replace("_", " ").replace("-", " ")
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned or stem


def load_upstream_index(repo_dir: Path) -> Tuple[Dict[str, Dict[str, Any]], Dict[str, Dict[str, Any]]]:
    by_filename: Dict[str, Dict[str, Any]] = {}
    by_id: Dict[str, Dict[str, Any]] = {}
    idx_path = repo_dir / "docs" / "api" / "search-index.json"
    if not idx_path.exists():
        return by_filename, by_id
    with open(idx_path, "r", encoding="utf-8") as f:
        data = json.load(f)
    for item in data.get("workflows", []):
        if not isinstance(item, dict):
            continue
        fn = str(item.get("filename") or "").strip()
        wid = str(item.get("id") or "").strip()
        if fn:
            by_filename[fn.lower()] = item
        if wid:
            by_id[wid.lower()] = item
    return by_filename, by_id


def ingest(source_dir: Optional[Path] = None) -> Dict[str, Any]:
    tmp_dir: Optional[Path] = None
    try:
        if source_dir is None:
            tmp_dir = Path(tempfile.mkdtemp(prefix="zie619_n8n_"))
            print(f"[Ingest] Cloning {REPO_URL} into {tmp_dir}...")
            res = subprocess.run(
                ["git", "clone", "--depth", "1", REPO_URL, str(tmp_dir)],
                capture_output=True,
                text=True,
            )
            if res.returncode == 0:
                repo_dir = tmp_dir
            else:
                print(f"[Ingest] git clone failed ({res.stderr.strip()}); downloading archive ZIP via Python...")
                zip_path = tmp_dir / "repo.zip"
                req = urllib.request.Request(ARCHIVE_ZIP_URL, headers={"User-Agent": "ShadowFlow-Ingest/1.0"})
                with urllib.request.urlopen(req, timeout=120) as r, open(zip_path, "wb") as zf:
                    shutil.copyfileobj(r, zf)
                extract_dir = tmp_dir / "extracted"
                extract_dir.mkdir(parents=True, exist_ok=True)
                with zipfile.ZipFile(zip_path, "r") as zf:
                    zf.extractall(extract_dir)
                roots = [p for p in extract_dir.iterdir() if p.is_dir()]
                if not roots:
                    raise RuntimeError("Empty archive extracted")
                repo_dir = roots[0]
        else:
            repo_dir = source_dir

        by_filename, by_id = load_upstream_index(repo_dir)
        print(f"[Ingest] Loaded upstream search-index.json entries: {len(by_filename)}")

        workflows_root = repo_dir / "workflows"
        if not workflows_root.exists():
            raise RuntimeError(f"Missing workflows/ directory in {repo_dir}")

        json_files = sorted(workflows_root.rglob("*.json"))

        # Check templates/ for any valid n8n workflow JSONs (those with a "nodes" list)
        extra_template_files: List[Path] = []
        templates_root = repo_dir / "templates"
        if templates_root.exists():
            for tf in sorted(templates_root.rglob("*.json")):
                try:
                    with open(tf, "r", encoding="utf-8-sig") as f:
                        probe = json.load(f)
                    if isinstance(probe, dict) and isinstance(probe.get("nodes"), list):
                        extra_template_files.append(tf)
                except Exception:
                    pass

        all_source_files = json_files + extra_template_files
        print(
            f"[Ingest] Discovered {len(json_files)} files in workflows/ + "
            f"{len(extra_template_files)} valid workflow files in templates/ = {len(all_source_files)} total."
        )

        if WORKFLOWS_OUT_DIR.exists():
            shutil.rmtree(WORKFLOWS_OUT_DIR)
        WORKFLOWS_OUT_DIR.mkdir(parents=True, exist_ok=True)

        used_ids: set[str] = set()
        catalog: List[Dict[str, Any]] = []
        categories_count: Dict[str, int] = {}
        skipped: List[Tuple[str, str]] = []
        total_out_bytes = 0
        max_file_bytes = 0

        for src_path in all_source_files:
            rel = src_path.relative_to(repo_dir).as_posix()
            try:
                with open(src_path, "r", encoding="utf-8-sig") as f:
                    raw = json.load(f)
            except Exception as err:
                skipped.append((rel, f"JSON parse error: {err}"))
                continue

            if not isinstance(raw, dict):
                skipped.append((rel, "Root JSON is not an object"))
                continue

            nodes = raw.get("nodes")
            if not isinstance(nodes, list):
                skipped.append((rel, "Missing nodes array"))
                continue

            base_id = sanitize_id(src_path.stem)
            wid = base_id
            suffix = 2
            while wid.lower() in used_ids:
                wid = f"{base_id}_{suffix}"
                suffix += 1
            used_ids.add(wid.lower())

            meta = by_filename.get(src_path.name.lower()) or by_id.get(src_path.stem.lower()) or {}

            folder_name = src_path.parent.name if src_path.parent != workflows_root else "General"
            raw_name = str(meta.get("name") or raw.get("name") or "").strip()
            name = raw_name if raw_name else humanize_filename(src_path.stem)

            non_sticky_nodes = [
                n for n in nodes if isinstance(n, dict) and str(n.get("type") or "") != "n8n-nodes-base.stickyNote"
            ]
            node_count = len(non_sticky_nodes) if non_sticky_nodes else len(nodes)

            integrations = meta.get("integrations")
            if not isinstance(integrations, list) or not integrations:
                integrations = derive_integrations_from_nodes(nodes)
            integrations = [str(x).strip() for x in integrations if str(x).strip()][:12]

            category = str(meta.get("category") or "").strip()
            if not category:
                category = infer_category(folder_name, integrations, nodes)

            trigger_type = str(meta.get("trigger_type") or "").strip() or infer_trigger_type(nodes)
            complexity = str(meta.get("complexity") or "").strip() or infer_complexity(node_count)

            description = str(meta.get("description") or raw.get("description") or "").strip()
            if not description:
                svc_list = ", ".join(integrations[:4]) if integrations else folder_name
                description = (
                    f"{trigger_type} n8n workflow integrating {svc_list} "
                    f"across {node_count} nodes."
                )

            raw_tags = meta.get("tags") or raw.get("tags") or []
            tags: List[str] = []
            seen_tags = set()
            for t in raw_tags:
                val = t.get("name") if isinstance(t, dict) else t
                s = str(val or "").strip()
                if s and s.lower() not in seen_tags:
                    seen_tags.add(s.lower())
                    tags.append(s)
            for svc in integrations[:6]:
                if svc.lower() not in seen_tags:
                    seen_tags.add(svc.lower())
                    tags.append(svc)

            # Write compact minified workflow JSON (with any leaked upstream tokens redacted)
            out_file = WORKFLOWS_OUT_DIR / f"{wid}.json"
            clean_raw = redact_secrets(raw)
            serialized = json.dumps(clean_raw, ensure_ascii=False, separators=(",", ":"))
            out_bytes = serialized.encode("utf-8")
            with open(out_file, "wb") as f:
                f.write(out_bytes)

            size = len(out_bytes)
            total_out_bytes += size
            if size > max_file_bytes:
                max_file_bytes = size

            categories_count[category] = categories_count.get(category, 0) + 1
            catalog.append(
                {
                    "id": wid,
                    "name": name,
                    "description": description,
                    "category": category,
                    "vertical": folder_name,
                    "integrations": integrations,
                    "tags": tags[:10],
                    "nodeCount": node_count,
                    "triggerType": trigger_type,
                    "complexity": complexity,
                }
            )

        index_payload = {
            "source": "Zie619/n8n-workflows",
            "license": "MIT",
            "total": len(catalog),
            "categories": sorted(categories_count.keys()),
            "categoryCounts": dict(sorted(categories_count.items())),
            "workflows": catalog,
        }
        index_bytes = json.dumps(index_payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        with open(INDEX_OUT_PATH, "wb") as f:
            f.write(index_bytes)

        summary = {
            "discovered": len(all_source_files),
            "exported": len(catalog),
            "skipped": len(skipped),
            "skipped_details": skipped[:20],
            "index_bytes": len(index_bytes),
            "workflows_total_bytes": total_out_bytes,
            "max_workflow_bytes": max_file_bytes,
            "categories": len(categories_count),
        }
        print(json.dumps(summary, indent=2))
        if skipped:
            print("[WARN] Skipped files:", skipped[:20], file=sys.stderr)
        return summary
    finally:
        if tmp_dir and tmp_dir.exists():
            shutil.rmtree(tmp_dir, ignore_errors=True)


if __name__ == "__main__":
    src = Path(sys.argv[1]) if len(sys.argv) > 1 else None
    ingest(src)
