#!/usr/bin/env bash
# Simulated remote host for the offline Pi full-tier tests. Not part of the
# shipped tool.
#
# test/pi-full.test.js registers the extension's read/write/edit/bash tools
# against Pi's real tool implementations and points the real CLI here through
# PI_REMOTE_CORE_SCRIPT, exactly as test/subprocess.test.js does. The real WSL
# kernel would open an ssh session; this one runs the remote command inside WSL
# instead, so the "remote" files of a test are ordinary files under its
# .scratch/<unique>/remote/ directory and the local ones under
# .scratch/<unique>/local/. Nothing here connects to anything.
#
# FAKE_REMOTE_DISCONNECT (through WSLENV) simulates a channel that is gone: the
# remote command is NOT run, and the CLI's own runtime-failure shape (stderr
# starting with "pi-remote:" and exit 1) is produced.
# FAKE_REMOTE_FAIL_AFTER simulates the ambiguous case: when the remote command
# contains that text it is run first and only then does the call end with
# FAKE_REMOTE_FAIL_AFTER_RC (7 by default). A test uses it on the write step
# alone, where "the change happened but the caller cannot know" is the point.
set -u

# The kernel's first argument is the command word (start/status/stop/exec);
# only exec is exercised here.
if [[ ${1:-} != exec ]]; then
  printf 'fake remote kernel: only "exec" is simulated, got "%s"\n' "${1:-}" >&2
  exit 2
fi
shift

while [[ $# -gt 0 ]]; do
  case $1 in
    --profile|--user|--host|--port|--known-hosts-win|--expect-distribution|--persist)
      shift 2
      ;;
    --)
      shift
      break
      ;;
    *)
      break
      ;;
  esac
done

if [[ -n ${FAKE_REMOTE_DISCONNECT:-} ]]; then
  printf 'pi-remote: no live master for this profile: simulated disconnect\n' >&2
  exit "${FAKE_REMOTE_DISCONNECT_RC:-1}"
fi

"$@"
rc=$?
if [[ -n ${FAKE_REMOTE_FAIL_AFTER:-} && "$*" == *"$FAKE_REMOTE_FAIL_AFTER"* ]]; then
  printf 'fake remote kernel: simulated failure after the command ran\n' >&2
  exit "${FAKE_REMOTE_FAIL_AFTER_RC:-7}"
fi
exit "$rc"
