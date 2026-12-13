#!/usr/bin/env python3
"""
ShadowFlow D1 Blog Synchronization Script
Syncs all articles from public/blogs.json to the Cloudflare D1 database (local or remote)
via wrangler d1 execute using temporary SQL batch files.
Supports --prune-slugs=<comma-separated> to remove consolidated duplicate slugs.
"""

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path
from typing import List, Optional

BASE_DIR = Path(__file__).resolve().parent.parent
BLOGS_JSON_PATH = BASE_DIR / "public" / "blogs.json"
WORKER_DIR = BASE_DIR / "worker"


def _resolve_wrangler_cmd() -> List[str]:
    node_bin = shutil.which("node")
    local_wrangler = WORKER_DIR / "node_modules" / "wrangler" / "bin" / "wrangler.js"
    if node_bin and local_wrangler.exists():
        return [node_bin, str(local_wrangler)]
    npx_bin = shutil.which("npx.cmd") or shutil.which("npx")
    if npx_bin:
        return [npx_bin, "wrangler"]
    return ["npx", "wrangler"]


def sql_escape(s):
    if s is None:
        return "NULL"
    return "'" + str(s).replace("'", "''") + "'"


def generate_upsert_sql(post: dict) -> str:
    p_id = sql_escape(post.get("id") or post.get("slug"))
    slug = sql_escape(post.get("slug"))
    title = sql_escape(post.get("title"))
    excerpt = sql_escape(post.get("excerpt", ""))
    content = sql_escape(post.get("content", ""))
    category = sql_escape(post.get("category", "AI Automation"))
    pub_at = sql_escape(post.get("publishedAt", "2026-11-22"))
    up_at = sql_escape(post.get("updatedAt", "2026-11-22"))
    try:
        read_mins = int(post.get("readingTimeMinutes", 6))
    except (ValueError, TypeError):
        read_mins = 6
    raw_author = post.get("author")
    if isinstance(raw_author, dict):
        author_name = str(raw_author.get("name") or "Faisal Muhammad").strip() or "Faisal Muhammad"
        author_role_val = post.get("authorRole") or post.get("author_role") or raw_author.get("role") or "Chief AI Architect"
    else:
        author_name = str(raw_author or "Faisal Muhammad").strip() or "Faisal Muhammad"
        author_role_val = post.get("authorRole") or post.get("author_role") or "Chief AI Architect"
    author = sql_escape(author_name)
    author_role = sql_escape(str(author_role_val).strip() or "Chief AI Architect")
    keyword = sql_escape(post.get("targetKeyword", "ai workflow automation"))
    tags = sql_escape(json.dumps(post.get("tags", [])))
    schema = sql_escape(json.dumps(post.get("schemaJsonLd", {})))

    return f"""INSERT OR REPLACE INTO blogs (id, slug, title, excerpt, content, category, published_at, updated_at, reading_time_minutes, author, author_role, target_keyword, tags, schema_json_ld)
VALUES ({p_id}, {slug}, {title}, {excerpt}, {content}, {category}, {pub_at}, {up_at}, {read_mins}, {author}, {author_role}, {keyword}, {tags}, {schema});"""


def _execute_wrangler_sql(sql: str, remote: bool = True, tag: str = "sync") -> bool:
    temp_sql_file = WORKER_DIR / f"temp_{tag}_blogs.sql"
    try:
        with open(temp_sql_file, "w", encoding="utf-8") as f:
            f.write(sql)

        cmd = _resolve_wrangler_cmd() + ["d1", "execute", "shadowflow-db"]
        if remote:
            cmd.append("--remote")
        cmd.append(f"--file={temp_sql_file.name}")

        print(f"[Sync] Running wrangler: {' '.join(cmd)}")
        result = subprocess.run(
            cmd,
            cwd=str(WORKER_DIR),
            capture_output=True,
            text=True,
            shell=False,
        )

        if result.returncode == 0:
            return True
        print(f"[Sync] Wrangler D1 execute failed with exit code {result.returncode}:")
        print(result.stderr or result.stdout)
        return False
    finally:
        if temp_sql_file.exists():
            try:
                temp_sql_file.unlink()
            except Exception:
                pass


def delete_stale_slugs(slugs: List[str], remote: bool = True) -> bool:
    clean_slugs = [s.strip() for s in slugs if s and s.strip()]
    if not clean_slugs:
        return True
    statements = [f"DELETE FROM blogs WHERE slug = {sql_escape(s)};" for s in clean_slugs]
    ok = _execute_wrangler_sql("\n".join(statements), remote=remote, tag="prune")
    if ok:
        print(f"[Sync] Pruned {len(clean_slugs)} consolidated duplicate slugs from D1 (remote={remote}).")
    return ok


def verify_d1_count(remote: bool = True) -> Optional[int]:
    cmd = _resolve_wrangler_cmd() + ["d1", "execute", "shadowflow-db"]
    if remote:
        cmd.append("--remote")
    cmd.extend(["--command", "SELECT COUNT(*) as total FROM blogs;", "--json"])
    result = subprocess.run(
        cmd,
        cwd=str(WORKER_DIR),
        capture_output=True,
        text=True,
        shell=False,
    )
    if result.returncode != 0:
        print(f"[Sync] Count verification failed: {result.stderr or result.stdout}")
        return None
    try:
        parsed = json.loads(result.stdout)
        if isinstance(parsed, list) and parsed:
            results = parsed[0].get("results", [])
            if results:
                count = int(results[0].get("total", 0))
                print(f"[Sync] Verified D1 blogs table row count: {count}")
                return count
    except Exception as e:
        print(f"[Sync] Could not parse D1 count JSON: {e}")
    return None


def sync_blogs_to_d1(remote: bool = True, verify: bool = False) -> bool:
    if not BLOGS_JSON_PATH.exists():
        print(f"[Sync] Error: {BLOGS_JSON_PATH} not found.")
        return False

    with open(BLOGS_JSON_PATH, "r", encoding="utf-8") as f:
        data = json.load(f)

    posts = data.get("posts", [])
    if not posts:
        print("[Sync] No posts found to sync.")
        return False

    print(f"[Sync] Preparing SQL batch for {len(posts)} posts...")
    statements = [generate_upsert_sql(p) for p in posts]
    batch_sql = "\n\n".join(statements)

    ok = _execute_wrangler_sql(batch_sql, remote=remote, tag="sync")
    if ok:
        print(f"[Sync] Successfully synchronized {len(posts)} articles to D1 (remote={remote})!")
        if verify:
            verify_d1_count(remote=remote)
    return ok


if __name__ == "__main__":
    is_remote = "--local" not in sys.argv
    do_verify = "--verify" in sys.argv
    prune_arg = next((a for a in sys.argv if a.startswith("--prune-slugs=")), None)
    if prune_arg:
        raw_list = prune_arg.split("=", 1)[1].split(",")
        if not delete_stale_slugs(raw_list, remote=is_remote):
            sys.exit(1)
    success = sync_blogs_to_d1(remote=is_remote, verify=do_verify)
    sys.exit(0 if success else 1)
