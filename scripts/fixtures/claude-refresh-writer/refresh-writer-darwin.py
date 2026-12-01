# /// script
# requires-python = ">=3.9"
# dependencies = []
# ///
# How to run: /usr/bin/python3 scripts/fixtures/claude-refresh-writer/refresh-writer-darwin.py

from __future__ import annotations

import errno
import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory


def find_pinned_cli() -> Path | None:
    home = Path.home()
    bases = (home / ".bun/install/cache", home / "projects/forks/meridian-dev/node_modules", home / "projects/forks/meridian/node_modules")
    for base in bases:
        for manifest in (base / "@anthropic-ai").glob("claude-code-darwin-arm64*/package.json"):
            package = json.loads(manifest.read_text())
            cli = manifest.with_name("claude")
            if package.get("version") == "2.1.322" and cli.is_file():
                return cli
    return None


def shim_text(suffix: str) -> str:
    return (
        '#!/bin/sh\n'
        'if [ "$1" != find-generic-password ]; then exit 44; fi\n'
        'while [ "$#" -gt 1 ] && [ "$1" != -s ]; do shift; done\n'
        'case "$2" in\n'
        '  "Claude Code-credentials") printf "%s\\n" login >> "$FIXTURE_WITNESSES" ;;\n'
        f'  "Claude Code-credentials-{suffix}") printf "%s\\n" isolated >> "$FIXTURE_WITNESSES" ;;\n'
        '  "Claude Code") printf "%s\\n" default-api >> "$FIXTURE_WITNESSES" ;;\n'
        f'  "Claude Code-{suffix}") printf "%s\\n" isolated-api >> "$FIXTURE_WITNESSES" ;;\n'
        '  *) printf "%s\\n" other >> "$FIXTURE_WITNESSES" ;;\n'
        'esac\n'
        'exit 44\n'
    )


def run_fixture(binary: Path, root: Path) -> int:
    cli = root / "claude"
    shutil.copy2(binary, cli)
    subprocess.run(["/usr/bin/xattr", "-d", "com.apple.quarantine", str(cli)], check=False, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
    home = root / "home"
    home.mkdir(mode=0o700)
    secure = root / "secure"
    secure.mkdir(mode=0o700)
    witness = root / "witnesses"
    shim = root / "security"
    hashed = hashlib.sha256(str(secure).encode()).hexdigest()[:8]
    shim.write_text(shim_text(hashed))
    shim.chmod(0o700)
    for dest in ("config", "cache", "data", "state", "tmp"):
        (root / dest).mkdir(mode=0o700)

    policy = """(version 1)
(allow default)
(deny network*)
(allow network-bind (local ip "localhost:*"))
(allow network-inbound (local ip "localhost:*"))
(allow network-outbound (remote ip "localhost:*"))
(deny file-read* (subpath "/Users"))
(deny process-exec (literal "/usr/bin/security"))
(deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.securityd.xpc") (global-name "com.apple.security.agent"))
"""
    env = {
        "HOME": str(home), "PATH": f"{root}:/usr/bin:/bin", "USER": "meridian-fixture",
        "TMPDIR": str(root / "tmp"), "XDG_CONFIG_HOME": str(root / "config"),
        "XDG_CACHE_HOME": str(root / "cache"), "XDG_DATA_HOME": str(root / "data"),
        "XDG_STATE_HOME": str(root / "state"), "FIXTURE_WITNESSES": str(witness),
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1", "DISABLE_AUTOUPDATER": "1",
    }
    sandbox = ["/usr/bin/sandbox-exec", "-p", policy]
    probe = f"""
import errno, os, socket, subprocess, sys
with socket.socket() as listener:
    listener.bind(('127.0.0.1', 0)); listener.listen()
    with socket.create_connection(listener.getsockname(), timeout=1), listener.accept()[0]: pass
for family, dest in [(socket.AF_INET, ('192.0.2.1',9)), (socket.AF_INET6, ('2001:db8::1',9))]:
    with socket.socket(family) as client:
        client.settimeout(1)
        if client.connect_ex(dest) not in ({errno.EACCES}, {errno.EPERM}): sys.exit(21)
try:
    subprocess.run(['/usr/bin/security', 'help'], capture_output=True, timeout=2)
except PermissionError: pass
else: sys.exit(22)
try:
    os.listdir('/Users')
except PermissionError: pass
else: sys.exit(23)
"""
    check = subprocess.run(sandbox + ["/usr/bin/python3", "-c", probe], cwd=root, env=env, capture_output=True, timeout=8)
    if check.returncode != 0:
        print(f"darwin-isolation-unverified code={check.returncode}")
        return 11
    print("darwin-loopback-host-home-native-security-isolated", flush=True)
    version = subprocess.run(sandbox + [str(cli), "--version"], cwd=root, env=env, capture_output=True, timeout=8)
    if version.returncode != 0 or not version.stdout.startswith(b"2.1.322 "):
        print("darwin-pinned-cli-unverified")
        return 11
    def observe(child_env: dict[str, str], args: list[str]) -> tuple[int, int, int, int, int]:
        witness.write_text("")
        try:
            subprocess.run(sandbox + [str(cli), *args], cwd=root, env=child_env, capture_output=True, timeout=12)
        except subprocess.TimeoutExpired:
            if args[0] != "-p":
                raise
            print("darwin-access-only-probe-bounded", flush=True)
        labels = witness.read_text().splitlines()
        return (labels.count("login"), labels.count("isolated"), labels.count("default-api"), labels.count("isolated-api"), labels.count("other"))

    auth_status = ["auth", "status", "--json"]
    redirected = {**env, "CLAUDE_SECURESTORAGE_CONFIG_DIR": str(secure)}
    managed = {**redirected, "CLAUDE_CODE_OAUTH_TOKEN": "sk-ant-oat01-synthetic-darwin-fixture"}
    checks = [
        ("control", observe(env, auth_status)),
        ("override", observe(redirected, auth_status)),
        ("access-only", observe(managed, ["-p", "fixture", "--setting-sources", "", "--tools", "", "--max-turns", "1"])),
    ]
    for label, (login, isolated, default_api, isolated_api, other) in checks:
        print(f"darwin-{label} login={login} isolated={isolated} default_api={default_api} isolated_api={isolated_api} other={other}")
    _, control = checks[0]
    _, override = checks[1]
    _, injected = checks[2]
    passed = control[0] > 0 and override[0] == 0 and override[1] > 0 and override[2] == 0 and override[4] == 0
    return 0 if passed and injected[0] == injected[2] == injected[4] == 0 else 11


def main() -> int:
    if sys.platform != "darwin":
        print("darwin-fixture-platform-unavailable")
        return 11
    try:
        cli = find_pinned_cli()
        if cli is None:
            print("darwin-pinned-cli-unavailable")
            return 11
        with TemporaryDirectory(prefix="meridian-isolated-fixture-", dir="/private/tmp") as temporary:
            return run_fixture(cli, Path(temporary))
    except (OSError, subprocess.TimeoutExpired, ValueError):
        print("darwin-fixture-failed")
        return 11


if __name__ == "__main__":
    raise SystemExit(main())
