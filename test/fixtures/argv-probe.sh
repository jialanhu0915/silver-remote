#!/usr/bin/env bash
# argv/stdin/stderr probe for the Windows -> WSL bridge. Not part of the shipped
# tool. test/wsl-probe.test.js runs it through real wsl.exe to prove argv
# boundaries, bytes and the exit code survive the trip; test/subprocess.test.js
# installs it in place of the WSL kernel (PI_REMOTE_CORE_SCRIPT) to prove the
# same through the public command line. It never connects to anything.
#
# PROBE_STDERR and PROBE_RC reach the probe from the Windows side through
# WSLENV, so a run can also write a known line to stderr and choose its exit
# code. The probe's own argv handling stays a plain echo: whatever it is handed
# is what it prints.
if [[ ${1:-} == --exit ]]; then
  exit "${2:-0}"
fi
printf 'argc=%s\n' "$#"
for a in "$@"; do printf 'arg=%s\n' "$a"; done
printf 'stdin-begin\n'
cat
printf 'stdin-end\n'
if [[ -n ${PROBE_STDERR:-} ]]; then
  printf 'stderr-begin\n%s\nstderr-end\n' "$PROBE_STDERR" >&2
fi
exit "${PROBE_RC:-0}"
