#!/usr/bin/bash
set -eu

case "${1:-real}" in
  real|controlled|cli-first|meridian-first|meridian-first-legacy|native-stale|native-dead|access-only-shape|access-only-route|managed-tests|managed-typecheck)
    mode=${1:-real}
    worktree=$(realpath "$(dirname "$0")/../../..")
    cache=${BUN_INSTALL_CACHE_DIR:-$HOME/.bun/install/cache}
    sdk=$cache/@anthropic-ai/claude-agent-sdk@0.2.141@@@1
    cli=$cache/@anthropic-ai/claude-code-linux-x64@2.1.322@@@1/claude
    zod=$cache/zod@4.4.3@@@1
    deps=${MERIDIAN_FIXTURE_DEPS:-$worktree/node_modules}
    if [[ ! -r $sdk/sdk.mjs || ! -x $cli || ! -r $zod/package.json || ! -d $deps/zod || ! -d $deps/@anthropic-ai/claude-agent-sdk ]]; then
      printf '%s\n' pinned-fixture-inputs-missing
      exit 2
    fi
    if unshare --user --map-root-user --net -- /usr/bin/bash "$0" netns \
      "$(readlink /proc/self/ns/net)" "$worktree" "$sdk" "$cli" "$deps" "$zod" "$mode" 2>/dev/null; then
      exit 0
    else
      status=$?
      if ((status != 10 && status != 11)); then printf '%s\n' fixture-launch-failed; fi
      exit "$status"
    fi
    ;;
  netns)
    # This sysctl is per-network-namespace. Never set it on the invoking host.
    [[ $(readlink /proc/self/ns/net) != "$2" ]]
    ip link set lo up
    sysctl -qw net.ipv4.ip_unprivileged_port_start=0
    exec bwrap --unshare-user --unshare-pid --unshare-ipc --unshare-uts \
      --disable-userns --die-with-parent --new-session --clearenv \
      --ro-bind /usr /usr --symlink usr/lib /lib --symlink usr/lib /lib64 \
      --symlink usr/bin /bin --proc /proc --dev /dev --tmpfs /tmp --tmpfs /etc \
      --dir /home/fixture --chdir /home/fixture \
      --ro-bind "$3/src" /work/src --ro-bind "$3/scripts/fixtures/claude-refresh-writer" /work/scripts/fixtures/claude-refresh-writer \
      --ro-bind "$3/package.json" /work/package.json \
      --ro-bind "$3/tsconfig.json" /work/tsconfig.json --ro-bind "$3/bin" /work/bin \
      --ro-bind "$6" /work/node_modules \
      --ro-bind "$7" /work/node_modules/zod \
      --ro-bind "$4" /work/node_modules/@anthropic-ai/claude-agent-sdk \
      --ro-bind "$5" /work/fixture-bin/claude \
      --setenv PATH /usr/bin --setenv HOME /home/fixture --setenv TMPDIR /tmp \
      --setenv XDG_CONFIG_HOME /home/fixture/config --setenv XDG_CACHE_HOME /home/fixture/cache \
      --setenv XDG_DATA_HOME /home/fixture/data --setenv XDG_STATE_HOME /home/fixture/state \
      --setenv XDG_RUNTIME_DIR /home/fixture/runtime --setenv MERIDIAN_CONFIG_DIR /home/fixture/meridian \
      /usr/bin/bash /work/scripts/fixtures/claude-refresh-writer/refresh-writer-overlap.sh sandbox "$2" "$8"
    ;;
  sandbox)
    [[ $HOME == /home/fixture && $PWD == "$HOME" && $(readlink /proc/self/ns/net) != "$2" ]]
    python3 - <<'PY'
import errno
import socket

assert {name for _, name in socket.if_nameindex()} == {"lo"}
with socket.create_server(("127.0.0.1", 443)) as listener:
    with socket.create_connection(listener.getsockname(), timeout=1), listener.accept()[0]:
        pass
for family, address in [(socket.AF_INET, ("192.0.2.1", 9)), (socket.AF_INET6, ("2001:db8::1", 9))]:
    with socket.socket(family) as probe:
        assert probe.connect_ex(address) == errno.ENETUNREACH
PY
    printf '%s\n' loopback-only-verified
    umask 077
    if ! mkdir -p "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$XDG_DATA_HOME" "$XDG_STATE_HOME" "$XDG_RUNTIME_DIR" "$MERIDIAN_CONFIG_DIR"; then
      printf '%s\n' fixture-config-init-failed
      exit 11
    fi
    if ! {
      printf '%s\n' 'hosts: files' > /etc/nsswitch.conf &&
      printf '%s\n' '127.0.0.1 localhost platform.claude.com console.anthropic.com api.anthropic.com claude.ai' > /etc/hosts
    }; then
      printf '%s\n' fixture-hosts-init-failed
      exit 11
    fi
    if ! openssl req -config /dev/null -x509 -newkey rsa:2048 -noenc -days 1 -subj /CN=fixture \
      -addext 'subjectAltName=IP:127.0.0.1,DNS:platform.claude.com,DNS:console.anthropic.com,DNS:api.anthropic.com,DNS:claude.ai' \
      -keyout /tmp/fixture.key -out /tmp/fixture.crt >/dev/null; then
      printf '%s\n' fixture-tls-init-failed
      exit 11
    fi
    export NODE_EXTRA_CA_CERTS=/tmp/fixture.crt
    export CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 DISABLE_AUTOUPDATER=1
    export FIXTURE_SANDBOX_NETNS=$(readlink /proc/self/ns/net)
    export FIXTURE_MODE=$3
    if [[ $FIXTURE_MODE == managed-tests || $FIXTURE_MODE == access-only-route ]]; then
      printf '%s\n' 90e497ba185c468da4a452ec8c0a615c > /etc/machine-id
    fi
    if [[ $FIXTURE_MODE == managed-tests ]]; then
      for file in managed-claude-sdk-auth sdk-process-gate sdk-process-gate-close cache-keepalive-runner proxy-cache-keepalive; do
        MERIDIAN_TEST_DISABLE_SDK_PROCESS_GATE=1 timeout --kill-after=3s 65s bun test --timeout 30000 "/work/src/__tests__/$file.test.ts" 2>&1
      done
      exit 0
    fi
    if [[ $FIXTURE_MODE == managed-typecheck ]]; then
      timeout --kill-after=3s 60s /usr/bin/node /work/node_modules/typescript/bin/tsc --noEmit -p /work/tsconfig.json || exit 11
      printf '%s\n' fixture-typecheck-passed
      exit 0
    fi
    run_budget=32s
    if [[ $FIXTURE_MODE == native-dead ]]; then run_budget=100s; fi
    timeout --kill-after=3s "$run_budget" bun --no-install --no-env-file -e '
      try {
        await import("/work/scripts/fixtures/claude-refresh-writer/refresh-writer-overlap.ts")
      } catch (error) {
        const message = error instanceof Error ? error.message : ""
        const categories = [
          [/not found|ENOENT/i, "fixture-bootstrap-file-missing"],
          [/import|module|package/i, "fixture-import-failed"],
          [/not a function|undefined|null/i, "fixture-bootstrap-runtime-unsupported"],
          [/permission|denied|access/i, "fixture-bootstrap-access-denied"],
          [/network|certificate|SSL/i, "fixture-bootstrap-network-failed"],
          [/syntax|unexpected|expected/i, "fixture-bootstrap-syntax-failed"],
        ]
        console.log(categories.find(([pattern]) => pattern.test(message))?.[1] ?? "fixture-bootstrap-failed")
        process.exitCode = 11
      }
    ' 2> >(
      while IFS= read -r line; do
        case "$line" in
          *'Cannot find '*"'@anthropic-ai/sdk"*) printf '%s\n' fixture-anthropic-sdk-dependency-missing ;;
          *'Cannot find '*"'@modelcontextprotocol/sdk"*) printf '%s\n' fixture-mcp-sdk-dependency-missing ;;
          *'Cannot find '*"'zod"*) printf '%s\n' fixture-zod-dependency-missing ;;
          *'Cannot find '*"'@anthropic-ai/claude-agent-sdk"*) printf '%s\n' fixture-agent-sdk-import-missing ;;
          *'Cannot find '*|*'Cannot resolve'*|*'Could not resolve'*|*'ModuleNotFound'*) printf '%s\n' fixture-import-failed ;;
          *'Script not found'*) printf '%s\n' fixture-script-not-found ;;
          *'Export named'*) printf '%s\n' fixture-export-missing ;;
          *'SyntaxError:'*|*'Unexpected '*|*'Expected '*|*'parse error'*) printf '%s\n' fixture-syntax-error ;;
          *'Permission denied'*) printf '%s\n' fixture-runtime-permission-failed ;;
          *'No such file or directory'*) printf '%s\n' fixture-runtime-file-missing ;;
          *'error:'*|*'Error:'*) printf '%s\n' fixture-runtime-error ;;
        esac
      done
    )
    ;;
  *) printf '%s\n' fixture-mode-invalid; exit 2 ;;
esac
