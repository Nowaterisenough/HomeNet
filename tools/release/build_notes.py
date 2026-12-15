"""Publish a versioned changelog and a concise GitHub release body for HomeNet."""
import argparse
import re
from pathlib import Path

import notes_feed

VERSION = re.compile(r"v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)")
GROUPS = {
    "feature": "新功能", "improvement": "改进", "performance": "性能改进",
    "fix": "错误修复", "security": "安全", "documentation": "文档", "other": "其他更新",
}


def version(tag):
    match = VERSION.fullmatch(tag)
    return tuple(map(int, match.groups())) if match else ()


def build(tag, published):
    current = version(tag)
    if not current:
        raise ValueError("Expected vMAJOR.MINOR.PATCH")
    # Only published, lower versions on this checkout's release line are boundaries.
    refs = notes_feed.git("for-each-ref", "--format=%(refname:strip=2) %(objectname) %(*objectname)", "refs/tags")
    by_commit = {}
    for ref in refs:
        name, sha, *peeled = ref.split()
        if name not in published or not version(name) or version(name) >= current:
            continue
        commit = peeled[0] if peeled else sha
        if version(name) > version(by_commit.get(commit, "")):
            by_commit[commit] = name
    base = next((by_commit[rev] for rev in notes_feed.git("rev-list", "--first-parent", "HEAD")
                 if rev in by_commit), "")
    subjects = notes_feed.git("log", "--no-merges", "--reverse", "--topo-order", "--format=%s",
                              f"refs/tags/{base}..HEAD" if base else "HEAD")
    return notes_feed.history(tag, base, subjects, set(by_commit.values()))


def markdown(release):
    lines = []
    for key, label in GROUPS.items():
        changes = [item for item in release["changes"] if item["type"] == key]
        if not changes:
            continue
        lines.append(f"## {label}")
        for item in changes:
            text = item["title"].replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
            text = re.sub(r"([\\*_\[\]])", r"\\\1", text)
            lines.append("- " + ("**破坏性变更** " if item["breaking"] else "") + text)
        lines.append("")
    if not lines:
        lines.extend(["本次重新打包，没有新增提交。", ""])
    return "\n".join(lines)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--tag", required=True)
    sources = parser.add_mutually_exclusive_group(required=True)
    sources.add_argument("--published", type=Path, help="One published release tag per line")
    sources.add_argument("--local", action="store_true", help="Use merged local tags for the offline copy")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    tags = notes_feed.git("tag", "--merged", "HEAD") if args.local else args.published.read_text(encoding="utf-8").splitlines()
    feed = build(args.tag, set(tags))
    args.out.mkdir(exist_ok=True, parents=True)
    notes_feed.write(args.out / "changelog.json", feed)
    (args.out / "release-notes.md").write_text(markdown(feed["releases"][0]), encoding="utf-8")
