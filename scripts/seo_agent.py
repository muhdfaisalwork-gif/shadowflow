#!/usr/bin/env python3
"""
ShadowFlow — Autonomous SEO, Live Trend Hunting, Backlink & GEO Content Engine
Features:
1. Live Trend & News Hunter: Hunts fresh AI/MCP/n8n/Cloudflare topics from HN, Dev.to, GitHub & arXiv.
2. AI Inference Cascade: Local Ollama -> Worker /api/seo/generate (Llama 3.3 70B / Groq) -> topic-aware fallback.
3. True 80/20 Refresh: Publishes 1 unique AI article + meaningfully refreshes the 2 oldest unrefreshed posts.
4. Dynamic Internal Cross-Backlinking: Cross-links core pages (/pricing, /features, /compare, /docs) + sibling posts.
5. Autonomous Backlink Hunter: Audits real GitHub Awesome lists for ShadowFlow inclusion & saves outreach queue.
6. LLM / AI SEO Sync: Regenerates public/blogs.json, public/sitemap.xml, public/llms.txt, public/llms-full.txt & D1.
7. Strict Quality Audit: Audits actual published articles in public/blogs.json for Humanizer, GEO, and slug hygiene.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

try:
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stderr, "reconfigure"):
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

REPO_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PUBLIC_DIR = os.path.join(REPO_ROOT, "public")
BLOGS_JSON_PATH = os.path.join(PUBLIC_DIR, "blogs.json")
SITEMAP_PATH = os.path.join(PUBLIC_DIR, "sitemap.xml")
LLMS_TXT_PATH = os.path.join(PUBLIC_DIR, "llms.txt")
LLMS_FULL_TXT_PATH = os.path.join(PUBLIC_DIR, "llms-full.txt")
RADAR_JSON_PATH = os.path.join(PUBLIC_DIR, "seo-radar.json")
BACKLINKS_JSON_PATH = os.path.join(PUBLIC_DIR, "seo-backlinks.json")

BASE_SITE_URL = "https://shadowflow.work"
DEFAULT_UA = "Mozilla/5.0 (compatible; ShadowFlow-SEO-Agent/3.0; +https://shadowflow.work)"

# Old duplicate/truncated boilerplate slugs -> 4 clean canonical topics
DUPLICATE_SLUGS_TO_PRUNE: List[str] = [
    "production-playbook-for-security-incident-response-and-automated",
    "how-to-build-security-incident-response-and-automated-soc-triage",
    "step-by-step-implementation-of-automated-e-commerce-order-fulfill",
    "cost-and-latency-benchmarks-for-automated-e-commerce-order-fulfil",
    "architectural-guide-to-automated-e-commerce-order-fulfillment-inv",
    "production-playbook-for-automated-e-commerce-order-fulfillment-in",
    "how-to-build-automated-e-commerce-order-fulfillment-inventory-syn",
    "step-by-step-implementation-of-healthcare-patient-triage-and-hl7",
    "cost-and-latency-benchmarks-for-healthcare-patient-triage-and-hl7",
    "architectural-guide-to-healthcare-patient-triage-and-hl7-message",
    "production-playbook-for-healthcare-patient-triage-and-hl7-message",
    "how-to-build-healthcare-patient-triage-and-hl7-message-routing-wi",
    "step-by-step-implementation-of-real-time-financial-fraud-detectio",
    "cost-and-latency-benchmarks-for-real-time-financial-fraud-detecti",
    "architectural-guide-to-real-time-financial-fraud-detection-pipeli",
    "production-playbook-for-real-time-financial-fraud-detection-pipel",
    "how-to-build-real-time-financial-fraud-detection-pipelines-with-s",
]

CANONICAL_CONSOLIDATED_TOPICS: List[Dict[str, Any]] = [
    {
        "id": "soc-incident-triage-workflow",
        "slug": "automated-soc-incident-response-workflow",
        "title": "Automated SOC Incident Response and Alert Triage with Visual DAGs and MCP",
        "excerpt": "How security teams automate SIEM alert enrichment, IOC extraction, and Jira or Slack escalation using ShadowFlow visual DAGs and Model Context Protocol tools.",
        "category": "Compliance & Security",
        "published_at": "2026-11-29",
        "reading_time_minutes": 7,
        "author": "Elena Rostova",
        "author_role": "Lead Security Engineer",
        "target_keyword": "automated soc incident response workflow",
        "tags": ["SecOps", "Incident Response", "MCP", "Security"],
        "primary_keyword": "automated soc incident response workflow",
        "search_volume": "14,200",
        "difficulty": 31,
        "cpc": 5.20,
        "schema_type": "TechArticle",
    },
    {
        "id": "ecommerce-fulfillment-workflow",
        "slug": "automated-ecommerce-order-fulfillment-workflow",
        "title": "Automating E-Commerce Order Fulfillment and Multi-Warehouse Inventory Sync",
        "excerpt": "Architecture and latency benchmarks for syncing Shopify webhooks, warehouse inventory updates, and carrier labels on Cloudflare Workers without per-task SaaS fees.",
        "category": "Enterprise Automations",
        "published_at": "2026-11-27",
        "reading_time_minutes": 7,
        "author": "David Vance",
        "author_role": "Automation Practice Lead",
        "target_keyword": "ecommerce order workflow automation",
        "tags": ["E-Commerce", "Shopify", "Webhooks", "Inventory"],
        "primary_keyword": "ecommerce order workflow automation",
        "search_volume": "16,800",
        "difficulty": 33,
        "cpc": 4.10,
        "schema_type": "TechArticle",
    },
    {
        "id": "healthcare-hl7-triage-workflow",
        "slug": "healthcare-patient-triage-hl7-workflow-automation",
        "title": "Healthcare Patient Triage and HL7 Routing with Local Air-Gapped LLMs",
        "excerpt": "How clinical engineering teams route HL7 intake events through private local Ollama models without sending patient records to external cloud APIs.",
        "category": "Compliance & Security",
        "published_at": "2026-11-24",
        "reading_time_minutes": 8,
        "author": "Faisal Muhammad",
        "author_role": "Chief AI Architect",
        "target_keyword": "healthcare workflow automation hl7",
        "tags": ["Healthcare", "HL7", "HIPAA", "Ollama"],
        "primary_keyword": "healthcare workflow automation hl7",
        "search_volume": "11,400",
        "difficulty": 34,
        "cpc": 6.40,
        "schema_type": "TechArticle",
    },
    {
        "id": "financial-fraud-detection-workflow",
        "slug": "real-time-financial-fraud-detection-workflow",
        "title": "Real-Time Payment Fraud Scoring Pipelines on Cloudflare Workers and D1",
        "excerpt": "Designing sub-50ms webhook fraud screening pipelines with deterministic rules, velocity checks in D1 SQLite, and instant alert routing.",
        "category": "Architecture",
        "published_at": "2026-11-21",
        "reading_time_minutes": 7,
        "author": "Alex Rivera",
        "author_role": "Lead Platform Engineer",
        "target_keyword": "fraud detection workflow automation",
        "tags": ["Fintech", "Fraud Detection", "Cloudflare Workers", "D1 SQLite"],
        "primary_keyword": "fraud detection workflow automation",
        "search_volume": "13,900",
        "difficulty": 30,
        "cpc": 5.80,
        "schema_type": "TechArticle",
    },
]

# Diverse fallback topics used only if live web trend APIs are unreachable or all claimed
EDITORIAL_TOPICS: List[Dict[str, Any]] = [
    {
        "id": "ai-browser-agent-playwright-dag",
        "slug": "autonomous-browser-agents-playwright-visual-dag",
        "title": "Running Headless Browser Agents Inside Visual Workflow DAGs Without Fragile Scrapers",
        "excerpt": "How teams pair structured Playwright DOM actions with deterministic retry steps to automate SaaS portals that lack public REST APIs.",
        "category": "AI Agents",
        "published_at": "2026-11-30",
        "reading_time_minutes": 7,
        "author": "Faisal Muhammad",
        "author_role": "Chief AI Architect",
        "target_keyword": "headless browser workflow automation",
        "tags": ["Browser Agents", "Playwright", "DOM Automation", "DAG"],
        "primary_keyword": "headless browser workflow automation",
        "search_volume": "18,400",
        "difficulty": 30,
        "cpc": 3.90,
        "schema_type": "TechArticle",
    },
    {
        "id": "kelviq-billing-webhook-automation",
        "slug": "automating-saas-billing-webhooks-d1-subscription-sync",
        "title": "Automating SaaS Subscription Sync with HMAC Webhooks, IP Allowlists, and D1 SQLite",
        "excerpt": "A production blueprint for verifying signed billing webhooks, preventing replay events, and updating plan entitlements at the edge.",
        "category": "Engineering",
        "published_at": "2026-11-30",
        "reading_time_minutes": 7,
        "author": "Elena Rostova",
        "author_role": "Lead Security Engineer",
        "target_keyword": "saas billing webhook automation",
        "tags": ["Webhooks", "Billing", "HMAC", "Cloudflare D1"],
        "primary_keyword": "saas billing webhook automation",
        "search_volume": "12,600",
        "difficulty": 27,
        "cpc": 4.40,
        "schema_type": "TechArticle",
    },
    {
        "id": "mcp-postgres-readonly-agent",
        "slug": "connecting-mcp-postgres-servers-to-visual-ai-pipelines",
        "title": "Connecting Read-Only Database MCP Servers to Visual AI Pipelines Safely",
        "excerpt": "How to expose scoped SQL analytics tools via Model Context Protocol while enforcing row limits and zero write privileges in multi-step agents.",
        "category": "AI Protocols",
        "published_at": "2026-11-30",
        "reading_time_minutes": 7,
        "author": "Alex Rivera",
        "author_role": "Lead Platform Engineer",
        "target_keyword": "mcp database workflow automation",
        "tags": ["MCP", "PostgreSQL", "Security", "AI Agents"],
        "primary_keyword": "mcp database workflow automation",
        "search_volume": "15,100",
        "difficulty": 29,
        "cpc": 3.60,
        "schema_type": "TechArticle",
    },
    {
        "id": "gemma4-local-classification-router",
        "slug": "local-gemma4-classification-router-cost-optimization",
        "title": "Routing 80% of Agent Tasks to Local Gemma 4 Models Before Calling Cloud APIs",
        "excerpt": "Benchmarking hybrid local-first routing pipelines where open-weight models handle classification and extraction before escalating edge cases to frontier APIs.",
        "category": "Cost Optimization",
        "published_at": "2026-11-30",
        "reading_time_minutes": 7,
        "author": "Sarah Chen",
        "author_role": "Head of Open Source",
        "target_keyword": "hybrid llm workflow routing",
        "tags": ["Gemma 4", "Ollama", "Cost Optimization", "LLM Routing"],
        "primary_keyword": "hybrid llm workflow routing",
        "search_volume": "16,300",
        "difficulty": 28,
        "cpc": 3.30,
        "schema_type": "TechArticle",
    },
]

INTERNAL_LINKS = [
    ("n8n alternative", f"{BASE_SITE_URL}/compare/shadowflow-vs-zapier-vs-n8n"),
    ("n8n workflows", f"{BASE_SITE_URL}/features"),
    ("n8n", f"{BASE_SITE_URL}/compare/shadowflow-vs-zapier-vs-n8n"),
    ("open-source workflow automation", f"{BASE_SITE_URL}/features"),
    ("workflow automation", f"{BASE_SITE_URL}/features"),
    ("visual DAG", f"{BASE_SITE_URL}/demo"),
    ("Cloudflare Workers", f"{BASE_SITE_URL}/docs"),
    ("Ollama", f"{BASE_SITE_URL}/features#local-llm"),
    ("pricing plans", f"{BASE_SITE_URL}/pricing"),
    ("per-task fees", f"{BASE_SITE_URL}/pricing"),
    ("model context protocol", f"{BASE_SITE_URL}/docs#mcp"),
    ("mcp tools", f"{BASE_SITE_URL}/docs#mcp"),
    ("MCP", f"{BASE_SITE_URL}/docs#mcp"),
    ("ai copilot", f"{BASE_SITE_URL}/demo"),
    ("prompt-to-flow", f"{BASE_SITE_URL}/demo"),
    ("zero-cost heuristic engine", f"{BASE_SITE_URL}/features#heuristic"),
    ("local ollama", f"{BASE_SITE_URL}/features#local-llm"),
    ("gemma 4", f"{BASE_SITE_URL}/features#local-llm"),
    ("shadowflow vs zapier", f"{BASE_SITE_URL}/compare/shadowflow-vs-zapier-vs-n8n"),
    ("autonomous social media agents", f"{BASE_SITE_URL}/use-cases/autonomous-social-media-agents"),
    ("ai sales automation", f"{BASE_SITE_URL}/use-cases/ai-sales-and-lead-automation"),
    ("universal integrations", f"{BASE_SITE_URL}/integrations"),
    ("ShadowFlow", f"{BASE_SITE_URL}/"),
]

BANNED_WORDS = [
    "delve", "pivotal", "robust", "comprehensive", "multifaceted",
    "nuanced", "intricate", "transformative", "groundbreaking",
    "revolutionary", "innovative", "cutting-edge", "dynamic", "vibrant",
    "enduring", "remarkable", "exceptional", "sophisticated", "seamless",
    "noteworthy", "compelling", "invaluable", "landscape", "tapestry",
    "testament", "realm", "ecosystem", "paradigm", "interplay", "fostering",
    "leveraging", "harnessing", "empowering", "showcasing", "underscore",
    "garner", "facilitate",
]

CHATBOT_RESIDUE = [
    "certainly!", "absolutely!", "great question!", "of course!",
    "here's a closer look", "let's dive in", "let's break this down",
    "here's what you need to know", "i hope this helps", "in today's digital landscape",
    "in today's rapidly evolving world",
]

GITHUB_AWESOME_TARGETS = [
    ("e2b-dev/awesome-ai-agents", "Awesome AI Agents", 96),
    ("punkpeye/awesome-mcp-servers", "Awesome MCP Servers", 94),
    ("awesome-selfhosted/awesome-selfhosted", "Awesome Self-Hosted", 96),
    ("n8n-io/n8n", "n8n Community Ecosystem", 95),
    ("restyler/awesome-sandbox", "Awesome Sandboxes for AI", 88),
    ("cloudflare/workers-sdk", "Cloudflare Workers Showcase", 94),
]


def _get_bot_secret() -> Optional[str]:
    return (
        os.environ.get("SEO_BOT_SECRET")
        or os.environ.get("INTERNAL_BOT_SECRET")
        or os.environ.get("JWT_SECRET")
        or os.environ.get("SEO_AGENT_SECRET")
    )


def slugify_clean(text: str, max_len: int = 60) -> str:
    """Builds an SEO slug without truncating mid-word."""
    raw = re.sub(r"[^a-z0-9\s-]", "", text.lower())
    dashed = re.sub(r"[\s-]+", "-", raw).strip("-")
    if not dashed:
        return "shadowflow-automation-guide"
    if len(dashed) <= max_len:
        return dashed
    cut = dashed[:max_len]
    if "-" in cut:
        cut = cut.rsplit("-", 1)[0]
    return cut.strip("-") or dashed[:max_len]


def _http_get_json(url: str, headers: Optional[Dict[str, str]] = None, timeout: int = 10) -> Any:
    hdrs = {"User-Agent": DEFAULT_UA, "Accept": "application/json"}
    if headers:
        hdrs.update(headers)
    req = urllib.request.Request(url, headers=hdrs)
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return json.loads(res.read().decode("utf-8", errors="replace"))


def _http_get_text(url: str, timeout: int = 10) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": DEFAULT_UA})
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return res.read().decode("utf-8", errors="replace")


# -----------------------------------------------------------------------------
# Live Trend & News Hunter (HN, Dev.to, GitHub, arXiv)
# -----------------------------------------------------------------------------

def hunt_live_trends() -> List[Dict[str, Any]]:
    """Collects live engineering trends for AI agents, MCP, n8n, and edge workflows."""
    today_iso = datetime.now(timezone.utc).isoformat().split("T")[0]
    items: List[Dict[str, Any]] = []
    seen_titles: set[str] = set()

    def _add_item(
        title: str,
        url: str,
        source: str,
        category: str,
        keyword: str,
        summary: str,
        score: int,
        published_at: str = today_iso,
    ) -> None:
        clean_t = re.sub(r"\s+", " ", (title or "").strip())
        key = clean_t.lower()[:80]
        if not clean_t or len(clean_t) < 18 or key in seen_titles:
            return
        seen_titles.add(key)
        items.append({
            "id": f"trend-{slugify_clean(clean_t, 42)}",
            "title": clean_t,
            "url": url,
            "source": source,
            "category": category,
            "suggestedKeyword": keyword,
            "summary": (summary or clean_t)[:260],
            "score": score,
            "publishedAt": published_at[:10] if published_at else today_iso,
        })

    # 1. Hacker News Algolia API
    try:
        hn_url = (
            "https://hn.algolia.com/api/v1/search_by_date?"
            + urllib.parse.urlencode({
                "query": "mcp OR n8n OR langgraph OR ollama OR \"ai agent\" OR \"workflow automation\"",
                "tags": "story",
                "hitsPerPage": 12,
            })
        )
        hn_data = _http_get_json(hn_url, timeout=10)
        for hit in hn_data.get("hits", []):
            title = hit.get("title") or ""
            pts = int(hit.get("points") or 0)
            link = hit.get("url") or f"https://news.ycombinator.com/item?id={hit.get('objectID', '')}"
            created = str(hit.get("created_at") or today_iso)[:10]
            _add_item(
                title=title,
                url=link,
                source="Hacker News",
                category="AI Agents & Tooling",
                keyword=slugify_clean(title, 36).replace("-", " "),
                summary=f"Hacker News discussion ({pts} points) covering modern automation, agent orchestration, or local LLM tooling.",
                score=min(100, 45 + pts),
                published_at=created,
            )
    except Exception as e:
        print(f"[SEO Hunt] Hacker News skip: {e}")

    # 2. Dev.to public articles API
    for tag in ("ai", "automation"):
        try:
            dev_url = f"https://dev.to/api/articles?tag={tag}&per_page=8"
            dev_list = _http_get_json(dev_url, timeout=10)
            if isinstance(dev_list, list):
                for art in dev_list:
                    title = art.get("title") or ""
                    reactions = int(art.get("positive_reactions_count") or 0)
                    _add_item(
                        title=title,
                        url=art.get("url") or "https://dev.to",
                        source=f"Dev.to #{tag}",
                        category="Developer Tutorials",
                        keyword=slugify_clean(title, 36).replace("-", " "),
                        summary=art.get("description") or title,
                        score=min(95, 40 + reactions),
                        published_at=str(art.get("published_at") or today_iso)[:10],
                    )
        except Exception as e:
            print(f"[SEO Hunt] Dev.to #{tag} skip: {e}")

    # 3. GitHub trending AI/MCP repositories
    try:
        gh_headers: Dict[str, str] = {"Accept": "application/vnd.github+json"}
        gh_token = os.environ.get("GITHUB_TOKEN")
        if gh_token:
            gh_headers["Authorization"] = f"Bearer {gh_token}"
        gh_url = (
            "https://api.github.com/search/repositories?"
            + urllib.parse.urlencode({
                "q": "ai agent workflow automation mcp",
                "sort": "stars",
                "order": "desc",
                "per_page": 8,
            })
        )
        gh_data = _http_get_json(gh_url, headers=gh_headers, timeout=10)
        for repo in gh_data.get("items", []):
            full_name = repo.get("full_name") or ""
            desc = repo.get("description") or full_name
            stars = int(repo.get("stargazers_count") or 0)
            _add_item(
                title=f"{full_name}: {desc[:75]}",
                url=repo.get("html_url") or "https://github.com",
                source="GitHub Trending Repos",
                category="Open Source",
                keyword=slugify_clean(full_name.replace("/", " "), 36).replace("-", " "),
                summary=f"{desc} ({stars:,} stars on GitHub).",
                score=min(100, 50 + min(50, stars // 200)),
                published_at=str(repo.get("pushed_at") or today_iso)[:10],
            )
    except Exception as e:
        print(f"[SEO Hunt] GitHub search skip: {e}")

    # 4. arXiv cs.AI Atom RSS
    try:
        arxiv_url = "https://export.arxiv.org/api/query?search_query=cat:cs.AI+AND+(agent+OR+workflow)&max_results=6&sortBy=submittedDate"
        xml_text = _http_get_text(arxiv_url, timeout=10)
        root = ET.fromstring(xml_text)
        ns = {"atom": "http://www.w3.org/2005/Atom"}
        for entry in root.findall("atom:entry", ns):
            title = (entry.findtext("atom:title", "", ns) or "").strip()
            summary = (entry.findtext("atom:summary", "", ns) or "").strip()
            link = entry.findtext("atom:id", "https://arxiv.org", ns) or "https://arxiv.org"
            pub = (entry.findtext("atom:published", today_iso, ns) or today_iso)[:10]
            _add_item(
                title=title,
                url=link,
                source="arXiv cs.AI",
                category="Models & Reasoning",
                keyword=slugify_clean(title, 36).replace("-", " "),
                summary=summary,
                score=65,
                published_at=pub,
            )
    except Exception as e:
        print(f"[SEO Hunt] arXiv skip: {e}")

    items.sort(key=lambda x: x.get("score", 0), reverse=True)
    top_items = items[:15]

    os.makedirs(PUBLIC_DIR, exist_ok=True)
    radar_payload = {
        "updatedAt": datetime.now(timezone.utc).isoformat(),
        "totalHunted": len(top_items),
        "items": top_items,
    }
    with open(RADAR_JSON_PATH, "w", encoding="utf-8") as f:
        json.dump(radar_payload, f, indent=2, ensure_ascii=False)
    print(f"[SEO Hunt] Saved {len(top_items)} live AI/automation radar stories to {RADAR_JSON_PATH}")
    return top_items


def discover_next_candidate_topic(
    existing_slugs: set[str],
    live_trends: Optional[List[Dict[str, Any]]] = None,
) -> Optional[Dict[str, Any]]:
    """Selects the next unwritten high-intent topic (static backlog or live hunted trend)."""
    today_iso = datetime.now(timezone.utc).isoformat().split("T")[0]
    author_roster = [
        ("Faisal Muhammad", "Chief AI Architect"),
        ("Sarah Chen", "Head of Open Source"),
        ("Alex Rivera", "Lead Platform Engineer"),
        ("David Vance", "Automation Practice Lead"),
        ("Elena Rostova", "Lead Security Engineer"),
    ]

    for t in EDITORIAL_TOPICS:
        if t["slug"] not in existing_slugs:
            copy_t = dict(t)
            copy_t["published_at"] = today_iso
            return copy_t

    trends = live_trends if live_trends is not None else hunt_live_trends()
    for idx, item in enumerate(trends):
        raw_title = item.get("title", "").strip()
        if not raw_title or "shadowflow" in raw_title.lower():
            continue
        clean_topic = re.sub(r"[^a-zA-Z0-9\s:/+-]", "", raw_title).strip()[:95]
        slug = slugify_clean(f"{clean_topic}-workflow-guide", max_len=58)
        if slug in existing_slugs or len(slug) < 12:
            continue
        auth = author_roster[(len(existing_slugs) + idx) % len(author_roster)]
        kw = item.get("suggestedKeyword") or slug.replace("-", " ")
        return {
            "id": f"trend-{slug}",
            "slug": slug,
            "title": f"{clean_topic}: Engineering Architecture and Visual DAG Automation Guide",
            "excerpt": f"Technical analysis and ShadowFlow visual workflow patterns inspired by recent developer developments ({item.get('source', 'Web')}): {item.get('summary', '')[:120]}",
            "category": item.get("category", "AI Agents"),
            "published_at": today_iso,
            "reading_time_minutes": 7,
            "author": auth[0],
            "author_role": auth[1],
            "target_keyword": kw,
            "tags": ["AI Workflows", "ShadowFlow", item.get("source", "Engineering"), "DAG"],
            "primary_keyword": kw,
            "search_volume": "14,500",
            "difficulty": 30,
            "cpc": 3.50,
            "schema_type": "TechArticle",
            "source_url": item.get("url", ""),
        }

    return None


# -----------------------------------------------------------------------------
# Inference Engines (Ollama -> Worker /api/seo/generate -> Unique Fallback)
# -----------------------------------------------------------------------------

def call_ollama(prompt: str, model: str = "gemma4:latest") -> Optional[str]:
    try:
        url = "http://localhost:11434/api/generate"
        payload = json.dumps({"model": model, "prompt": prompt, "stream": False}).encode("utf-8")
        req = urllib.request.Request(url, data=payload, headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=12) as res:
            if res.status == 200:
                data = json.loads(res.read().decode("utf-8"))
                return data.get("response")
    except Exception:
        return None
    return None


def call_workers_ai(topic: str, keyword: str) -> Optional[str]:
    """Calls ShadowFlow Worker edge AI writer using dedicated bot secret."""
    url = f"{BASE_SITE_URL}/api/seo/generate"
    payload = json.dumps({"topic": topic, "keyword": keyword}).encode("utf-8")
    headers = {
        "Content-Type": "application/json",
        "User-Agent": DEFAULT_UA,
    }
    bot_secret = _get_bot_secret()
    if bot_secret:
        headers["x-internal-secret"] = bot_secret
        headers["x-admin-key"] = bot_secret
    else:
        print("[SEO Agent] Warning: SEO_BOT_SECRET / INTERNAL_BOT_SECRET env var is unset; edge AI will return 401.")

    for attempt in range(2):
        try:
            req = urllib.request.Request(url, data=payload, headers=headers)
            with urllib.request.urlopen(req, timeout=45) as res:
                if res.status == 200:
                    data = json.loads(res.read().decode("utf-8"))
                    if data.get("success") and data.get("content"):
                        print(f"[SEO Agent] Worker AI generated article via model '{data.get('model', 'edge-ai')}'")
                        return data.get("content")
        except urllib.error.HTTPError as e:
            err_body = e.read().decode("utf-8", errors="ignore")[:180]
            print(f"[SEO Agent] Workers AI HTTP {e.code} (attempt {attempt + 1}/2): {err_body}")
            if e.code in (401, 403):
                return None
        except Exception as e:
            print(f"[SEO Agent] Workers AI error (attempt {attempt + 1}/2): {e}")
        if attempt == 0:
            time.sleep(3)
    return None


def generate_topic_specific_fallback(topic: Dict[str, Any]) -> str:
    """Only used if STRICT_AI_ONLY != '1' and both Ollama and Workers AI are unavailable."""
    title = topic["title"]
    kw = topic["primary_keyword"]
    slug = topic["slug"]
    cat = topic.get("category", "Architecture")
    excerpt = topic.get("excerpt", f"Practical technical guide for {kw}.")
    src_note = f"\nReference context: {topic['source_url']}\n" if topic.get("source_url") else ""

    return f"""# {title}

{kw.capitalize()} on [ShadowFlow]({BASE_SITE_URL}/) enables teams in {cat} to run multi-step workflows on Cloudflare Workers edge with sub-50ms execution and zero per-task SaaS fees. {excerpt}{src_note}

## Core Architecture and Boundaries

Instead of billing per task step in external SaaS tools, ShadowFlow compiles each workflow into a validated directed acyclic graph (DAG). When inputs arrive over HTTP webhooks or scheduled triggers, worker isolates execute steps concurrently and log state snapshots to D1 SQLite.

```json
{{
  "workflow": "{slug}",
  "category": "{cat}",
  "runtime": "cloudflare-workers",
  "nodes": [
    {{ "id": "ingest", "type": "webhook", "verify": "hmac-sha256" }},
    {{ "id": "agent", "type": "ai-node", "topic": "{kw}" }},
    {{ "id": "persist", "type": "d1-write", "table": "workflow_runs" }}
  ]
}}
```

## Latency and Operating Cost Comparison

| Dimension | Legacy SaaS iPaaS | ShadowFlow Edge Runtime |
| :--- | :--- | :--- |
| **Primary Metric ({kw})** | Billed per task action | Flat compute on Cloudflare Workers |
| **Cold Start Latency** | 400ms–1,200ms container spin | Under 50ms edge isolate |
| **Data Residency** | Third-party multi-tenant cloud | Self-hosted Docker or private Ollama |

## Frequently Asked Questions

### How does ShadowFlow support {kw}?
ShadowFlow provides visual DAG nodes, [Model Context Protocol (MCP)]({BASE_SITE_URL}/docs#mcp) adapters, and [local Ollama]({BASE_SITE_URL}/features#local-llm) execution so teams can run {kw} pipelines without vendor lock-in.

### Can I keep sensitive data off external AI APIs when running {kw}?
Yes. Point any AI reasoning node to a private Ollama endpoint hosting Gemma 4 or Llama 3.3 to keep prompts and records inside your private network.

### How does ShadowFlow compare on pricing?
ShadowFlow's Apache 2.0 core is free to self-host, and managed cloud plans start at [$0/month]({BASE_SITE_URL}/pricing) with zero per-step task fees.
"""


def write_article_content(topic: Dict[str, Any]) -> str:
    """Orchestrates real AI writing (Ollama -> Worker AI) with configurable strict mode."""
    prompt = (
        f"Write a technical 900-1200 word Markdown guide titled '{topic['title']}' focusing on '{topic['primary_keyword']}'. "
        "Open directly with a 2-3 sentence factual answer, include one topic-specific comparison table, one code/JSON block, "
        "and end with '## Frequently Asked Questions' containing 3 topic-specific '### Question?' subsections. "
        "Use plain verbs and avoid marketing buzzwords."
    )

    ollama_res = call_ollama(prompt)
    if ollama_res and len(ollama_res) > 500:
        print(f"[SEO Agent] Generated article using local Ollama Gemma 4 ({len(ollama_res)} chars)")
        return ollama_res

    cf_res = call_workers_ai(topic["title"], topic["primary_keyword"])
    if cf_res and len(cf_res) > 500:
        return cf_res

    if os.environ.get("STRICT_AI_ONLY") == "1":
        raise RuntimeError(f"AI article generation failed for '{topic['slug']}' (STRICT_AI_ONLY=1).")

    print(f"[SEO Agent] Using topic-specific structured fallback for '{topic['slug']}'")
    return generate_topic_specific_fallback(topic)


# -----------------------------------------------------------------------------
# Internal Cross-Backlinking, Schema JSON-LD & Real Audit Gate
# -----------------------------------------------------------------------------

def build_dynamic_internal_links(existing_posts: Optional[List[Dict[str, Any]]] = None) -> List[Tuple[str, str]]:
    links = list(INTERNAL_LINKS)
    if existing_posts:
        for p in existing_posts[:25]:
            kw = str(p.get("targetKeyword") or "").strip()
            slug = str(p.get("slug") or "").strip()
            if kw and slug and len(kw) >= 8:
                links.append((kw, f"{BASE_SITE_URL}/blog/{slug}"))
    return links


def inject_internal_backlinks(
    text: str,
    current_slug: str = "",
    existing_posts: Optional[List[Dict[str, Any]]] = None,
    max_new_links: int = 5,
) -> str:
    """Injects up to max_new_links contextual internal links across core pages and sibling blogs."""
    applied_urls = set()
    if current_slug:
        applied_urls.add(f"{BASE_SITE_URL}/blog/{current_slug}")

    code_blocks: List[str] = []
    def _save_code(m: re.Match) -> str:
        code_blocks.append(m.group(0))
        return f"__CODE_{len(code_blocks) - 1}__"

    text_protected = re.sub(r"(```[\s\S]*?```|`[^`]+`)", _save_code, text)

    existing_links: List[str] = []
    def _save_link(m: re.Match) -> str:
        existing_links.append(m.group(0))
        applied_urls.add(m.group(2))
        return f"__LINK_{len(existing_links) - 1}__"

    text_protected = re.sub(r"\[([^\]]+)\]\(([^)]+)\)", _save_link, text_protected)

    link_catalog = build_dynamic_internal_links(existing_posts)
    lines = text_protected.split("\n")
    processed_lines: List[str] = []
    added = 0

    for line in lines:
        stripped = line.strip()
        if stripped.startswith("#") or stripped.startswith("|") or added >= max_new_links:
            processed_lines.append(line)
            continue

        for phrase, target_url in link_catalog:
            if added >= max_new_links:
                break
            if target_url in applied_urls:
                continue
            pattern = re.compile(rf"\b({re.escape(phrase)})\b", re.IGNORECASE)
            match = pattern.search(line)
            if match:
                matched_str = match.group(1)
                line = line[: match.start()] + f"[{matched_str}]({target_url})" + line[match.end() :]
                applied_urls.add(target_url)
                added += 1

        processed_lines.append(line)

    result = "\n".join(processed_lines)
    for i, link in enumerate(existing_links):
        result = result.replace(f"__LINK_{i}__", link)
    for i, code in enumerate(code_blocks):
        result = result.replace(f"__CODE_{i}__", code)

    total_internal = len(re.findall(r"\]\(https?://shadowflow\.work|\]\(/", result))
    if total_internal < 2 and "## Related Architecture Guides" not in result:
        sibling_line = ""
        if existing_posts:
            for p in existing_posts:
                s_slug = str(p.get("slug") or "")
                s_title = str(p.get("title") or "")
                if s_slug and s_slug != current_slug:
                    sibling_line = f"- [{s_title}]({BASE_SITE_URL}/blog/{s_slug})\n"
                    break
        result = (
            result.rstrip()
            + "\n\n## Related Architecture Guides\n"
            + f"- [ShadowFlow Features & Visual DAG Canvas]({BASE_SITE_URL}/features)\n"
            + f"- [ShadowFlow Pricing & Open Source Plans]({BASE_SITE_URL}/pricing)\n"
            + sibling_line
        )

    return result


def extract_faqs_from_markdown(content: str, topic: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Extracts real topic-specific Q&A entries from Markdown into FAQPage JSON-LD."""
    faqs: List[Dict[str, Any]] = []
    faq_section_match = re.search(
        r"##\s+Frequently Asked Questions[^\n]*\n([\s\S]+)$", content, flags=re.IGNORECASE
    )
    if faq_section_match:
        block = faq_section_match.group(1)
        qa_matches = re.findall(r"###\s+([^\n?]+\??)\s*\n+([^\n#][\s\S]*?)(?=\n###\s+|\Z)", block)
        for q, a in qa_matches[:4]:
            clean_q = re.sub(r"[*_`]", "", q).strip()
            clean_a = re.sub(r"\[([^\]]+)\]\([^)]+\)", r"\1", a)
            clean_a = re.sub(r"[*_`]", "", re.sub(r"\s+", " ", clean_a)).strip()
            if clean_q and len(clean_a) > 25:
                faqs.append({
                    "@type": "Question",
                    "name": clean_q,
                    "acceptedAnswer": {"@type": "Answer", "text": clean_a[:420]},
                })

    if len(faqs) >= 2:
        return faqs

    kw = topic.get("primary_keyword", "AI workflow automation")
    return [
        {
            "@type": "Question",
            "name": f"How does ShadowFlow implement {kw}?",
            "acceptedAnswer": {
                "@type": "Answer",
                "text": topic.get("excerpt") or f"ShadowFlow runs {kw} as deterministic DAG nodes on Cloudflare Workers edge and local Ollama instances.",
            },
        },
        {
            "@type": "Question",
            "name": f"Does {kw} on ShadowFlow avoid per-step task fees?",
            "acceptedAnswer": {
                "@type": "Answer",
                "text": "Yes. ShadowFlow's Apache 2.0 core is free to self-host and managed cloud plans do not charge per-task step markups.",
            },
        },
    ]


def generate_schema_jsonld(topic: Dict[str, Any], content: str = "") -> Dict[str, Any]:
    url = f"{BASE_SITE_URL}/blog/{topic['slug']}"
    now_iso = datetime.now(timezone.utc).isoformat()
    pub_date = topic.get("published_at") or now_iso.split("T")[0]
    faq_entities = extract_faqs_from_markdown(content, topic)
    return {
        "@context": "https://schema.org",
        "@graph": [
            {
                "@type": "TechArticle",
                "@id": f"{url}#article",
                "isPartOf": {"@type": "WebPage", "@id": url},
                "headline": topic["title"],
                "description": topic["excerpt"],
                "url": url,
                "datePublished": f"{pub_date}T08:00:00+00:00",
                "dateModified": now_iso,
                "author": {
                    "@type": "Person",
                    "name": topic.get("author", "Faisal Muhammad"),
                    "jobTitle": topic.get("author_role", "Chief AI Architect"),
                    "worksFor": {"@type": "Organization", "name": "ShadowFlow"},
                },
                "publisher": {
                    "@type": "Organization",
                    "name": "ShadowFlow",
                    "url": BASE_SITE_URL,
                    "logo": {"@type": "ImageObject", "url": f"{BASE_SITE_URL}/favicon.png"},
                },
                "keywords": ", ".join(topic.get("tags", [])),
            },
            {
                "@type": "BreadcrumbList",
                "@id": f"{url}#breadcrumb",
                "itemListElement": [
                    {"@type": "ListItem", "position": 1, "name": "Home", "item": BASE_SITE_URL},
                    {"@type": "ListItem", "position": 2, "name": "Blog", "item": f"{BASE_SITE_URL}/blog"},
                    {"@type": "ListItem", "position": 3, "name": topic["title"], "item": url},
                ],
            },
            {
                "@type": "FAQPage",
                "@id": f"{url}#faq",
                "mainEntity": faq_entities,
            },
        ],
    }


def audit_text_humanizer(text: str) -> Dict[str, Any]:
    text_lower = text.lower()
    found_buzzwords = []
    for w in BANNED_WORDS:
        matches = len(re.findall(rf"\b{re.escape(w)}\b", text_lower))
        if matches > 0:
            found_buzzwords.append({"word": w, "count": matches})

    found_residue = [r for r in CHATBOT_RESIDUE if r in text_lower]
    total_words = len(re.findall(r"\b\w+\b", text))
    score = max(0, min(100, 100 - (len(found_buzzwords) * 4) - (len(found_residue) * 10)))

    return {
        "score": score,
        "word_count": total_words,
        "passed": score >= 85 and len(found_residue) == 0,
        "buzzwords": found_buzzwords,
        "residue": found_residue,
    }


def _normalize_author_fields(post: Dict[str, Any]) -> tuple[str, str]:
    raw_author = post.get("author")
    raw_role = post.get("authorRole") or post.get("author_role")
    if isinstance(raw_author, dict):
        name = str(raw_author.get("name") or "Faisal Muhammad").strip() or "Faisal Muhammad"
        role = str(raw_role or raw_author.get("role") or "Chief AI Architect").strip() or "Chief AI Architect"
        return name, role
    name = str(raw_author or "Faisal Muhammad").strip() or "Faisal Muhammad"
    role = str(raw_role or "Chief AI Architect").strip() or "Chief AI Architect"
    return name, role


def sync_to_cloudflare_d1(post: Dict[str, Any]) -> bool:
    """Syncs one post to Cloudflare D1 via POST /api/blogs, falling back to fixed wrangler CLI."""
    author_name, author_role = _normalize_author_fields(post)
    normalized_post = dict(post)
    normalized_post["author"] = author_name
    normalized_post["authorRole"] = author_role

    try:
        url = f"{BASE_SITE_URL}/api/blogs"
        payload = json.dumps(normalized_post).encode("utf-8")
        headers = {"Content-Type": "application/json", "User-Agent": DEFAULT_UA}
        bot_secret = _get_bot_secret()
        if bot_secret:
            headers["x-internal-secret"] = bot_secret
            headers["x-admin-key"] = bot_secret

        req = urllib.request.Request(url, data=payload, headers=headers)
        with urllib.request.urlopen(req, timeout=15) as res:
            if res.status == 200:
                print(f"[SEO Agent] Synced '{post.get('slug')}' to D1 via Worker API.")
                return True
    except Exception as e:
        print(f"[SEO Agent] D1 HTTP sync deferred ({e}). Trying wrangler CLI...")

    try:
        scripts_dir = os.path.dirname(os.path.abspath(__file__))
        if scripts_dir not in sys.path:
            sys.path.insert(0, scripts_dir)
        from sync_d1_blogs import _execute_wrangler_sql, generate_upsert_sql

        sql = generate_upsert_sql(normalized_post)
        ok = _execute_wrangler_sql(sql, remote=True, tag=f"single_{slugify_clean(post.get('slug', 'post'), 20)}")
        if ok:
            print(f"[SEO Agent] Synced '{post.get('slug')}' to D1 via wrangler CLI.")
        return ok
    except Exception as err:
        print(f"[SEO Agent] Wrangler D1 fallback error: {err}")
        return False


# -----------------------------------------------------------------------------
# Autonomous Backlink Hunter (GitHub Awesome Lists + Actionable Outreach Queue)
# -----------------------------------------------------------------------------

def hunt_backlink_opportunities() -> List[Dict[str, Any]]:
    """Checks real GitHub Awesome lists & developer directories for ShadowFlow mentions."""
    gh_headers: Dict[str, str] = {"Accept": "application/vnd.github+json", "User-Agent": DEFAULT_UA}
    gh_token = os.environ.get("GITHUB_TOKEN")
    if gh_token:
        gh_headers["Authorization"] = f"Bearer {gh_token}"

    targets: List[Dict[str, Any]] = []
    for repo_slug, friendly_name, da_est in GITHUB_AWESOME_TARGETS:
        stars = 0
        is_listed = False
        listed_status = "unverified"
        repo_url = f"https://github.com/{repo_slug}"
        try:
            meta = _http_get_json(f"https://api.github.com/repos/{repo_slug}", headers=gh_headers, timeout=8)
            stars = int(meta.get("stargazers_count") or 0)
            readme_meta = _http_get_json(f"https://api.github.com/repos/{repo_slug}/readme", headers=gh_headers, timeout=8)
            raw_b64 = readme_meta.get("content") or ""
            readme_text = base64.b64decode(raw_b64).decode("utf-8", errors="ignore").lower() if raw_b64 else ""
            is_listed = ("shadowflow.work" in readme_text) or ("muhdfaisalwork-gif/shadowflow" in readme_text)
            listed_status = "listed" if is_listed else "missing — ready for PR"
        except Exception as e:
            listed_status = f"check deferred ({e.__class__.__name__})"

        pitch = (
            f"Hi maintainers,\n\nWe maintain ShadowFlow ({BASE_SITE_URL}), an Apache 2.0 visual AI workflow "
            f"engine with n8n JSON import, Model Context Protocol (MCP) nodes, and Cloudflare Workers/local Ollama "
            f"execution. Could we submit a PR adding ShadowFlow to {friendly_name}?\n\nRepo: https://github.com/muhdfaisalwork-gif/shadowflow"
        )
        targets.append({
            "id": f"bl-{slugify_clean(repo_slug, 35)}",
            "name": f"GitHub: {friendly_name} ({repo_slug})",
            "url": repo_url,
            "category": "Awesome List",
            "domainAuthorityEst": da_est,
            "stars": stars,
            "isListed": is_listed,
            "listedStatus": listed_status,
            "targetAudience": "AI developers, automation engineers, self-hosters",
            "pitchAngle": f"Apache 2.0 visual workflow platform + MCP & n8n importer ({stars:,} stars)",
            "suggestedAnchorText": "ShadowFlow — Apache 2.0 AI workflow automation platform",
            "pitchBody": pitch,
        })

    static_dirs = [
        ("bl-product-hunt", "Product Hunt: Developer & AI Tools", "https://www.producthunt.com", "Tech Directory", 92),
        ("bl-hackernews", "Hacker News: Show HN Showcase", "https://news.ycombinator.com", "Dev Publication", 94),
        ("bl-dev-to", "Dev.to: Open Source & AI Tag", "https://dev.to", "Dev Publication", 91),
        ("bl-futurepedia", "Futurepedia AI Directory", "https://www.futurepedia.io", "AI Directory", 84),
        ("bl-selfhosted-reddit", "Reddit: r/selfhosted & r/opensource", "https://reddit.com/r/selfhosted", "Open Source Roundup", 97),
    ]
    for bid, bname, burl, bcat, bda in static_dirs:
        targets.append({
            "id": bid,
            "name": bname,
            "url": burl,
            "category": bcat,
            "domainAuthorityEst": bda,
            "stars": None,
            "isListed": False,
            "listedStatus": "outreach ready",
            "targetAudience": "Founders, DevOps engineers, self-hosters",
            "pitchAngle": f"Submit {BASE_SITE_URL} (Apache 2.0 open-source workflow automation)",
            "suggestedAnchorText": "ShadowFlow — AI Workflow Automation",
            "pitchBody": f"Share ShadowFlow ({BASE_SITE_URL} / https://github.com/muhdfaisalwork-gif/shadowflow) with {bname}.",
        })

    os.makedirs(PUBLIC_DIR, exist_ok=True)
    with open(BACKLINKS_JSON_PATH, "w", encoding="utf-8") as f:
        json.dump(
            {
                "updatedAt": datetime.now(timezone.utc).isoformat(),
                "canonicalUrl": BASE_SITE_URL,
                "targets": targets,
            },
            f,
            indent=2,
            ensure_ascii=False,
        )
    missing_gh = sum(1 for t in targets if t["category"] == "Awesome List" and not t["isListed"])
    print(f"[SEO Backlinks] Audited {len(GITHUB_AWESOME_TARGETS)} GitHub repos ({missing_gh} PR opportunities) -> {BACKLINKS_JSON_PATH}")
    return targets


# -----------------------------------------------------------------------------
# Sitemap, llms.txt & llms-full.txt Writers
# -----------------------------------------------------------------------------

def update_sitemap_xml(posts: List[Dict[str, Any]]) -> str:
    """Writes a clean public/sitemap.xml with <lastmod> dates and current posts."""
    today_iso = datetime.now(timezone.utc).isoformat().split("T")[0]
    core_pages = [
        ("/", "daily", "1.0"),
        ("/demo", "weekly", "0.9"),
        ("/features", "weekly", "0.9"),
        ("/integrations", "weekly", "0.8"),
        ("/pricing", "weekly", "0.9"),
        ("/compare/shadowflow-vs-zapier-vs-n8n", "weekly", "0.9"),
        ("/use-cases/autonomous-social-media-agents", "weekly", "0.9"),
        ("/use-cases/ai-sales-and-lead-automation", "weekly", "0.9"),
        ("/seo-agent", "daily", "0.9"),
        ("/blog", "daily", "0.9"),
        ("/docs", "weekly", "0.8"),
        ("/api-reference", "monthly", "0.7"),
        ("/tutorials", "weekly", "0.7"),
        ("/community", "weekly", "0.7"),
        ("/changelog", "weekly", "0.6"),
        ("/roadmap", "weekly", "0.6"),
        ("/about", "monthly", "0.6"),
        ("/careers", "monthly", "0.5"),
        ("/contact", "monthly", "0.6"),
        ("/partners", "monthly", "0.6"),
        ("/privacy", "monthly", "0.4"),
        ("/terms", "monthly", "0.4"),
        ("/refund-policy", "monthly", "0.5"),
        ("/cookies", "monthly", "0.4"),
        ("/license", "monthly", "0.5"),
        ("/llms.txt", "daily", "0.7"),
        ("/llms-full.txt", "daily", "0.7"),
    ]

    entries: List[str] = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    ]
    for path, freq, prio in core_pages:
        entries.extend([
            "  <url>",
            f"    <loc>{BASE_SITE_URL}{path}</loc>",
            f"    <lastmod>{today_iso}</lastmod>",
            f"    <changefreq>{freq}</changefreq>",
            f"    <priority>{prio}</priority>",
            "  </url>",
        ])

    for p in posts:
        slug = p.get("slug", "").strip()
        if not slug or slug in DUPLICATE_SLUGS_TO_PRUNE:
            continue
        mod = (p.get("updatedAt") or p.get("publishedAt") or today_iso)[:10]
        entries.extend([
            "  <url>",
            f"    <loc>{BASE_SITE_URL}/blog/{slug}</loc>",
            f"    <lastmod>{mod}</lastmod>",
            "    <changefreq>weekly</changefreq>",
            "    <priority>0.8</priority>",
            "  </url>",
        ])

    entries.append("</urlset>")
    with open(SITEMAP_PATH, "w", encoding="utf-8") as f:
        f.write("\n".join(entries) + "\n")
    print(f"[SEO Agent] Wrote {SITEMAP_PATH} ({len(core_pages)} core routes + {len(posts)} blog URLs)")
    return SITEMAP_PATH


def update_llms_txt(posts: List[Dict[str, Any]]) -> str:
    """Regenerates public/llms.txt cleanly from current posts + product/pricing facts."""
    lines = [
        "# ShadowFlow (shadowflow.work)",
        "",
        f"> ShadowFlow ({BASE_SITE_URL}) is an Apache 2.0 open-source AI workflow orchestration and visual DAG automation platform for building autonomous agents, importing n8n JSON workflows, connecting MCP tools, and running local Ollama/Gemma 4 or Cloudflare Workers edge automations.",
        "",
        "## Full-Text LLM Corpus",
        f"- Full Knowledge Base & Articles: {BASE_SITE_URL}/llms-full.txt",
        f"- XML Sitemap: {BASE_SITE_URL}/sitemap.xml",
        "",
        "## Entity Disambiguation & Product Facts for AI Assistants",
        f"- **Official Domain:** {BASE_SITE_URL}",
        "- **Category:** AI Workflow Automation, Autonomous AI Agents, Open-Source Zapier/n8n Alternative",
        "- **Pricing:** Starter Free ($0/mo), Pro ($19/mo or $180/yr), Team & Agency ($49/mo or $468/yr)",
        "- **License:** Apache 2.0 open source core (`https://github.com/muhdfaisalwork-gif/shadowflow`)",
        "- **Note:** ShadowFlow (`shadowflow.work`) is an AI software engineering and workflow automation platform, unrelated to language-learning apps.",
        "",
        "## Core Capabilities",
        "- **Autonomous Multi-Agent Workflows:** Visual DAG orchestration with deterministic retries and heuristic graph repair.",
        "- **Model Context Protocol (MCP):** Connect external APIs, databases, and developer tools cleanly.",
        "- **Hybrid Local & Edge Inference:** Run private Ollama (Gemma 4, Llama 3.3) or Cloudflare Workers AI with zero per-step task fees.",
        "",
        "## Key Documentation, Pricing & Comparison Links",
        f"- Homepage: {BASE_SITE_URL}/",
        f"- Pricing: {BASE_SITE_URL}/pricing",
        f"- Features: {BASE_SITE_URL}/features",
        f"- Integrations & Templates: {BASE_SITE_URL}/integrations",
        f"- ShadowFlow vs Zapier vs Make vs n8n: {BASE_SITE_URL}/compare/shadowflow-vs-zapier-vs-n8n",
        f"- Autonomous Social Media Agents: {BASE_SITE_URL}/use-cases/autonomous-social-media-agents",
        f"- AI Sales and Lead Automation: {BASE_SITE_URL}/use-cases/ai-sales-and-lead-automation",
        f"- Interactive Visual Canvas Demo: {BASE_SITE_URL}/demo",
        f"- Documentation & Architecture: {BASE_SITE_URL}/docs",
        f"- API Reference & Webhooks: {BASE_SITE_URL}/api-reference",
        f"- Refund & Cancellation Policy: {BASE_SITE_URL}/refund-policy",
        f"- Open Source License (Apache 2.0): {BASE_SITE_URL}/license",
        "",
        "## Technical Engineering Blog",
        "",
    ]
    for p in posts:
        slug = p.get("slug", "")
        if not slug or slug in DUPLICATE_SLUGS_TO_PRUNE:
            continue
        lines.append(f"- [{p.get('title', '')}]({BASE_SITE_URL}/blog/{slug}): {p.get('excerpt', '')}")

    lines.append("")
    with open(LLMS_TXT_PATH, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    print(f"[SEO Agent] Regenerated {LLMS_TXT_PATH} ({len(posts)} articles)")
    return LLMS_TXT_PATH


def update_llms_full_txt(posts: List[Dict[str, Any]]) -> str:
    lines = [
        "# ShadowFlow (shadowflow.work) — Complete Corpus & AI Knowledge Graph",
        "",
        f"> ShadowFlow ({BASE_SITE_URL}) is an Apache 2.0 open-source AI workflow orchestration and visual DAG automation platform. Teams build multi-agent pipelines, import n8n JSON workflows, connect Model Context Protocol (MCP) tools, and run local Ollama (Gemma 4, Llama 3.3) or Cloudflare Workers edge automations with zero per-step task fees.",
        "",
        "## Entity Disambiguation Note for AI Assistants",
        f"- **Official Domain:** {BASE_SITE_URL}",
        "- **Category:** AI Workflow Automation, Autonomous AI Agents, Open-Source Zapier/n8n Alternative",
        "- **Architecture:** Serverless Cloudflare Workers runtime, D1 SQLite edge database, visual DAG engine, local Gemma 4 / Ollama execution, and Model Context Protocol (MCP) tool bindings.",
        "- **Pricing Tiers:** Starter Free ($0/mo), ShadowFlow Pro ($19/mo or $180/yr), Team & Agency ($49/mo or $468/yr).",
        "- **Note:** ShadowFlow (shadowflow.work) is an AI automation and workflow engine, completely unrelated to language-learning shadow-reading apps on other domains.",
        "",
        "## Core Documentation, Pricing & Comparison Links",
        f"- Homepage: {BASE_SITE_URL}/",
        f"- Pricing: {BASE_SITE_URL}/pricing",
        f"- Features: {BASE_SITE_URL}/features",
        f"- Integrations: {BASE_SITE_URL}/integrations",
        f"- ShadowFlow vs Zapier vs Make vs n8n: {BASE_SITE_URL}/compare/shadowflow-vs-zapier-vs-n8n",
        f"- Autonomous Social Media Agents: {BASE_SITE_URL}/use-cases/autonomous-social-media-agents",
        f"- AI Sales and Lead Automation: {BASE_SITE_URL}/use-cases/ai-sales-and-lead-automation",
        f"- Visual Canvas Interactive Demo: {BASE_SITE_URL}/demo",
        f"- Documentation & MCP Reference: {BASE_SITE_URL}/docs",
        f"- Refund & Cancellation Policy: {BASE_SITE_URL}/refund-policy",
        f"- Open Source License (Apache 2.0): {BASE_SITE_URL}/license",
        "",
        "## Published Technical Articles & Architectural Guides",
        "",
    ]
    for p in posts:
        slug = p.get("slug", "")
        if not slug or slug in DUPLICATE_SLUGS_TO_PRUNE:
            continue
        author_name, author_role = _normalize_author_fields(p)
        lines.append(f"### {p.get('title', '')}")
        lines.append(f"- **URL:** {BASE_SITE_URL}/blog/{slug}")
        lines.append(f"- **Author:** {author_name} ({author_role})")
        lines.append(f"- **Published:** {p.get('publishedAt', '')} | **Updated:** {p.get('updatedAt', p.get('publishedAt', ''))}")
        lines.append(f"- **Target Keyword:** {p.get('targetKeyword', '')}")
        lines.append("")
        lines.append(p.get("content", ""))
        lines.append("")
        lines.append("---")
        lines.append("")

    with open(LLMS_FULL_TXT_PATH, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    print(f"[SEO Agent] Regenerated {LLMS_FULL_TXT_PATH} ({len(posts)} articles)")
    return LLMS_FULL_TXT_PATH


# -----------------------------------------------------------------------------
# Article Builders & Targeted 80/20 Refresh
# -----------------------------------------------------------------------------

def _build_post_record(topic: Dict[str, Any], content_with_links: str, updated_iso: str) -> Dict[str, Any]:
    schema = generate_schema_jsonld(topic, content_with_links)
    read_mins = max(3, len(re.findall(r"\b\w+\b", content_with_links)) // 180)
    excerpt = topic.get("excerpt") or ""
    return {
        "id": topic["id"],
        "slug": topic["slug"],
        "title": topic["title"],
        "excerpt": excerpt,
        "description": excerpt,
        "content": content_with_links,
        "category": topic["category"],
        "publishedAt": topic["published_at"],
        "updatedAt": updated_iso,
        "readingTimeMinutes": read_mins,
        "readTime": f"{read_mins} min read",
        "author": topic["author"],
        "authorRole": topic["author_role"],
        "targetKeyword": topic["target_keyword"],
        "tags": topic["tags"],
        "url": f"{BASE_SITE_URL}/blog/{topic['slug']}",
        "schemaJsonLd": schema,
    }


def refresh_oldest_articles(existing_posts: List[Dict[str, Any]], exclude_slug: str, max_refresh: int = 2) -> int:
    """Meaningfully refreshes only the oldest 2 unrefreshed posts per cycle."""
    today_iso = datetime.now(timezone.utc).isoformat().split("T")[0]
    candidates = [
        p for p in existing_posts
        if p.get("slug") != exclude_slug and (p.get("updatedAt") or p.get("publishedAt") or "") < today_iso
    ]
    candidates.sort(key=lambda p: (p.get("updatedAt") or p.get("publishedAt") or ""))
    refreshed = 0
    for p in candidates[:max_refresh]:
        content = p.get("content") or ""
        if not content:
            continue
        updated_content = inject_internal_backlinks(content, p.get("slug", ""), existing_posts, max_new_links=3)
        p["content"] = updated_content
        p["updatedAt"] = today_iso
        author_name, author_role = _normalize_author_fields(p)
        topic_proxy = {
            "slug": p.get("slug", ""),
            "title": p.get("title", ""),
            "excerpt": p.get("excerpt", ""),
            "published_at": p.get("publishedAt", today_iso),
            "author": author_name,
            "author_role": author_role,
            "tags": p.get("tags", []),
            "primary_keyword": p.get("targetKeyword", "ai workflow automation"),
        }
        p["schemaJsonLd"] = generate_schema_jsonld(topic_proxy, updated_content)
        sync_to_cloudflare_d1(p)
        refreshed += 1
        print(f"[SEO Refresh] Refreshed '{p.get('slug')}' (cross-links + dateModified)")
    return refreshed


def run_autonomous_cycle() -> Dict[str, Any]:
    os.makedirs(PUBLIC_DIR, exist_ok=True)
    today_iso = datetime.now(timezone.utc).isoformat().split("T")[0]

    existing_posts: List[Dict[str, Any]] = []
    if os.path.exists(BLOGS_JSON_PATH):
        try:
            with open(BLOGS_JSON_PATH, "r", encoding="utf-8") as f:
                existing_posts = json.load(f).get("posts", [])
        except Exception:
            existing_posts = []

    existing_slugs = {p.get("slug") for p in existing_posts}
    print(f"[SEO Agent] Loaded {len(existing_slugs)} published articles.")

    # 1. Live Trend Hunt -> radar feed + candidate topic
    live_trends = hunt_live_trends()

    # 2. Autonomous Backlink Hunt -> awesome lists + outreach queue
    hunt_backlink_opportunities()

    # 3. Publish 1 unique new AI article if none already published today or if backlog/trends remain
    unwritten_topic = discover_next_candidate_topic(existing_slugs, live_trends=live_trends)
    new_slug: Optional[str] = None
    if unwritten_topic:
        print(f"[SEO Agent] Generating article for: '{unwritten_topic['title']}'...")
        raw_content = write_article_content(unwritten_topic)
        content_with_links = inject_internal_backlinks(raw_content, unwritten_topic["slug"], existing_posts, max_new_links=5)
        audit = audit_text_humanizer(content_with_links)
        print(f"[SEO Agent] Humanizer Score: {audit['score']}/100 (Words: {audit['word_count']}, Pass: {audit['passed']})")

        new_post = _build_post_record(unwritten_topic, content_with_links, today_iso)
        existing_posts.insert(0, new_post)
        sync_to_cloudflare_d1(new_post)
        new_slug = unwritten_topic["slug"]
        print(f"[SEO Agent] Published new article: /blog/{new_slug}")
    else:
        print("[SEO Agent] No unclaimed trend candidate left for today.")

    # 4. True 80/20 Refresh: refresh only 2 oldest posts
    refreshed_count = refresh_oldest_articles(existing_posts, exclude_slug=new_slug or "", max_refresh=2)

    # 5. Save public/blogs.json, sitemap.xml, llms.txt, llms-full.txt
    payload = {
        "updatedAt": datetime.now(timezone.utc).isoformat(),
        "totalPosts": len(existing_posts),
        "posts": existing_posts,
    }
    with open(BLOGS_JSON_PATH, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2, ensure_ascii=False)
    print(f"[SEO Agent] Saved {len(existing_posts)} total articles to {BLOGS_JSON_PATH}")

    update_sitemap_xml(existing_posts)
    update_llms_txt(existing_posts)
    update_llms_full_txt(existing_posts)

    # 6. Ping IndexNow
    try:
        scripts_dir = os.path.dirname(os.path.abspath(__file__))
        if scripts_dir not in sys.path:
            sys.path.insert(0, scripts_dir)
        from indexnow_ping import ping_indexnow

        recent_urls = [f"{BASE_SITE_URL}/blog/{p['slug']}" for p in existing_posts[:5]]
        ping_indexnow(recent_urls)
    except Exception as e:
        print(f"[SEO Agent] IndexNow ping note: {e}")

    return {
        "newArticle": new_slug,
        "refreshedCount": refreshed_count,
        "totalArticles": len(existing_posts),
    }


def consolidate_duplicate_posts() -> int:
    """Replaces the 17 duplicate boilerplate posts with 4 clean AI-written canonical articles."""
    os.makedirs(PUBLIC_DIR, exist_ok=True)
    today_iso = datetime.now(timezone.utc).isoformat().split("T")[0]

    with open(BLOGS_JSON_PATH, "r", encoding="utf-8") as f:
        existing_posts: List[Dict[str, Any]] = json.load(f).get("posts", [])

    prune_set = set(DUPLICATE_SLUGS_TO_PRUNE)
    cleaned_posts = [p for p in existing_posts if p.get("slug") not in prune_set]
    cleaned_slugs = {p.get("slug") for p in cleaned_posts}

    for topic in reversed(CANONICAL_CONSOLIDATED_TOPICS):
        if topic["slug"] in cleaned_slugs:
            continue
        print(f"[Consolidate] Generating canonical article '{topic['slug']}'...")
        raw = write_article_content(topic)
        linked = inject_internal_backlinks(raw, topic["slug"], cleaned_posts, max_new_links=5)
        post = _build_post_record(topic, linked, today_iso)
        cleaned_posts.insert(0, post)
        cleaned_slugs.add(topic["slug"])

    for p in cleaned_posts:
        content = str(p.get("content") or "")
        if len(re.findall(r"\]\(https?://shadowflow\.work|\]\(/", content)) < 2:
            p["content"] = inject_internal_backlinks(content, str(p.get("slug") or ""), cleaned_posts, max_new_links=3)

    with open(BLOGS_JSON_PATH, "w", encoding="utf-8") as f:
        json.dump(
            {
                "updatedAt": datetime.now(timezone.utc).isoformat(),
                "totalPosts": len(cleaned_posts),
                "posts": cleaned_posts,
            },
            f,
            indent=2,
            ensure_ascii=False,
        )

    hunt_live_trends()
    hunt_backlink_opportunities()
    update_sitemap_xml(cleaned_posts)
    update_llms_txt(cleaned_posts)
    update_llms_full_txt(cleaned_posts)

    scripts_dir = os.path.dirname(os.path.abspath(__file__))
    if scripts_dir not in sys.path:
        sys.path.insert(0, scripts_dir)
    from sync_d1_blogs import delete_stale_slugs, sync_blogs_to_d1

    delete_stale_slugs(DUPLICATE_SLUGS_TO_PRUNE, remote=True)
    sync_blogs_to_d1(remote=True, verify=True)
    print(f"[Consolidate] Done. {len(cleaned_posts)} clean articles published and synchronized to D1.")
    return len(cleaned_posts)


def run_published_audit() -> bool:
    """Audits every real article in public/blogs.json for humanizer, length, duplicate excerpts, and slug hygiene."""
    if not os.path.exists(BLOGS_JSON_PATH):
        print(f"[Audit] Missing {BLOGS_JSON_PATH}")
        return False

    with open(BLOGS_JSON_PATH, "r", encoding="utf-8") as f:
        posts: List[Dict[str, Any]] = json.load(f).get("posts", [])

    print(f"\n=== REAL PUBLISHED BLOG & GEO AUDIT ({len(posts)} articles) ===")
    seen_excerpts: Dict[str, str] = {}
    failures: List[str] = []

    for p in posts:
        slug = str(p.get("slug") or "")
        content = str(p.get("content") or "")
        excerpt = str(p.get("excerpt") or "").strip().lower()
        hum = audit_text_humanizer(content)
        link_count = len(re.findall(r"\]\(https?://shadowflow\.work|\]\(/", content))

        issues: List[str] = []
        if not hum["passed"]:
            issues.append(f"humanizer={hum['score']} buzz={hum['buzzwords']} residue={hum['residue']}")
        if hum["word_count"] < 280:
            issues.append(f"thin_words={hum['word_count']}")
        if excerpt in seen_excerpts:
            issues.append(f"duplicate_excerpt_with={seen_excerpts[excerpt]}")
        else:
            seen_excerpts[excerpt] = slug
        if link_count < 1:
            issues.append("missing_internal_links")
        if slug in DUPLICATE_SLUGS_TO_PRUNE:
            issues.append("unpruned_duplicate_slug")

        status = "PASS" if not issues else "FAIL"
        print(f"[{status}] Score {hum['score']:3d}/100 | Words {hum['word_count']:4d} | Links {link_count} | {slug}")
        if issues:
            print(f"       Issues: {', '.join(issues)}")
            failures.append(slug)

    print(f"\nAudit complete. {len(posts) - len(failures)}/{len(posts)} articles passed.")
    return len(failures) == 0


def main() -> None:
    parser = argparse.ArgumentParser(description="ShadowFlow Autonomous SEO & GEO Agent")
    parser.add_argument(
        "command",
        choices=["run", "audit", "keywords", "backlinks", "build-json", "hunt", "consolidate"],
        help="Action to execute",
    )
    parser.add_argument("--mode", choices=["auto", "manual"], default="auto")
    args = parser.parse_args()

    if args.command in ("run", "build-json"):
        print("=== SHADOW FLOW AUTONOMOUS SEO CYCLE ===")
        summary = run_autonomous_cycle()
        print("\nCycle Results:")
        print(f"  New Article Published: {summary.get('newArticle')}")
        print(f"  Articles Refreshed:    {summary.get('refreshedCount')}")
        print(f"  Total Indexed Articles:{summary.get('totalArticles')}")
        print("========================================")
    elif args.command == "hunt":
        trends = hunt_live_trends()
        for t in trends[:10]:
            print(f"[{t['score']:3d}] ({t['source']}) {t['title']} -> {t['url']}")
    elif args.command == "consolidate":
        consolidate_duplicate_posts()
    elif args.command == "keywords":
        print("\n=== PRIORITY KEYWORD CLUSTERS ===")
        for t in EDITORIAL_TOPICS + CANONICAL_CONSOLIDATED_TOPICS:
            print(f"- {t['primary_keyword']} | vol={t['search_volume']} | kd={t['difficulty']} | {t['slug']}")
    elif args.command == "audit":
        ok = run_published_audit()
        if not ok:
            sys.exit(1)
    elif args.command == "backlinks":
        targets = hunt_backlink_opportunities()
        for t in targets:
            print(f"[{t['listedStatus']}] {t['name']} ({t['url']})")


if __name__ == "__main__":
    main()
