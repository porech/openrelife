"""Validate desktop versions before packaging and verify the complete public payload."""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import tomllib

ROOT = Path(__file__).resolve().parents[1]
PATCH = re.compile(r"1\.1\.(0|[1-9]\d*)")


def version(root=ROOT):
    def read_json(name):
        return json.loads((root / "electron-app" / name).read_text(encoding="utf-8"))

    project = tomllib.loads((root / "pyproject.toml").read_text(encoding="utf-8"))["project"]
    lock = read_json("package-lock.json")
    versions = {project["version"], read_json("package.json")["version"],
                lock["version"], lock["packages"][""]["version"]}
    if len(versions) != 1 or not PATCH.fullmatch(project["version"]):
        raise ValueError(f"Expected matching 1.1.x manifests and npm lock, got {versions}")
    return project["version"]


def check_tag(tag, current, previous_tags):
    if tag != f"v{current}" or not PATCH.fullmatch(current):
        raise ValueError(f"Expected tag v{current}, got {tag}")
    patches = [int(match[1]) for other in previous_tags if other != tag
               and other.startswith("v") and (match := PATCH.fullmatch(other[1:]))]
    if not patches or int(current.split(".")[-1]) != max(patches) + 1:
        raise ValueError("Expected the next sequential 1.1.x patch after the last stable tag")


def check_history(tag, current):
    def git(*args):
        return subprocess.check_output(["git", *args], cwd=ROOT, text=True).strip()

    check_tag(tag, current, git("tag", "--list", "v1.1.*").splitlines())
    if git("rev-parse", f"refs/tags/{tag}^{{commit}}") != git("rev-parse", "HEAD"):
        raise ValueError("Tag does not point to this checkout")
    git("merge-base", "--is-ancestor", "HEAD", "refs/remotes/origin/main")


def checksums(folder, current):
    names = sorted([f"OpenReLife-{current}-arm64.dmg", f"OpenReLife-{current}.dmg",
                    f"OpenReLife-{current}-windows-x64.zip"])
    if sorted(p.name for p in folder.iterdir()) != names:
        raise ValueError(f"Expected exactly {names}")
    lines = []
    for name in names:
        path = folder / name
        if not path.is_file() or path.is_symlink() or not path.stat().st_size:
            raise ValueError(f"Invalid asset: {name}")
        with path.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        lines.append(f"{digest}  {name}\n")
    (folder / "SHA256SUMS").write_text("".join(lines), encoding="ascii")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--tag")
    parser.add_argument("--assets", type=Path)
    args = parser.parse_args()
    current = version()
    if args.tag is not None:
        check_history(args.tag, current)
    if args.assets:
        checksums(args.assets, current)
    print(current)
