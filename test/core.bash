#!/usr/bin/env bash
# Behaviour tests for wsl/pi-remote-core. Runs inside WSL; no network is used.
#
#   bash test/core.bash <path-to-pi-remote-core>
#
# The path may be a Windows path (as handed over by test/core.test.js) or a WSL
# path. ssh is replaced by a stub on PATH that records its argv, so every
# assertion about flags, exit codes and stdin payloads is real behaviour of the
# kernel script, not of a real SSH connection.
set -u

core_arg=${1:-}
if [[ -z $core_arg ]]; then
  printf 'usage: core.bash <path-to-pi-remote-core>\n' >&2
  exit 2
fi
if [[ $core_arg == /* ]]; then
  core=$core_arg
else
  core=$(wslpath -u -- "$core_arg") || exit 2
fi
[[ -r $core ]] || { printf 'cannot read core script: %s\n' "$core" >&2; exit 2; }
core=$(cd -- "$(dirname -- "$core")" && pwd)/$(basename -- "$core")

bash_bin=$(command -v bash)
real_distro=${WSL_DISTRO_NAME:-}

# Scratch data stays inside the project. The runtime-dir assertions need a real
# 0700 mode, so the directory is checked first: on a mount without mode support
# (DrvFS without metadata) the suite reports itself blocked instead of silently
# weakening those assertions.
script_dir=$(cd -- "$(dirname -- "$0")" && pwd)
project_root=$(dirname -- "$script_dir")
scratch_root=$project_root/.scratch
mkdir -p -- "$scratch_root" || exit 1
work=$(mktemp -d "$scratch_root/core-suite.XXXXXX") || exit 1
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/home"

mode_probe=$work/mode-probe
mkdir -m 0700 -- "$mode_probe" || exit 1
probe_mode=$(stat -c %a -- "$mode_probe") || exit 1
if [[ $probe_mode != 700 ]]; then
  printf '# blocked: %s does not preserve mode 0700 (got %s); the runtime-dir permission assertions need a filesystem with mode support. Not verified, not loosened.\n' \
    "$scratch_root" "$probe_mode"
  exit 3
fi

bin=$work/bin
mkdir -p "$bin"
test_path="$bin:/usr/bin:/bin:/usr/sbin:/sbin"

cat > "$bin/ssh" <<'STUB'
#!/usr/bin/env bash
# Controlled stand-in for ssh: records argv, emulates `ssh -O` against the
# control path and creates/removes the master marker like `ssh -f` would.
{
  printf 'umask=%s\n' "$(umask)"
  printf 'argc=%s\n' "$#"
  for a in "$@"; do printf 'arg=%s\n' "$a"; done
} >> "${STUB_LOG:?STUB_LOG not set}"
control_path=""
op=""
starts_master=0
prev=""
for a in "$@"; do
  case $a in
    ControlPath=*) control_path=${a#ControlPath=} ;;
    -M) starts_master=1 ;;
  esac
  if [[ $prev == -O ]]; then op=$a; fi
  prev=$a
done
if [[ -n $op ]]; then
  if [[ -z $control_path || ! -e $control_path ]]; then
    printf 'Control socket connect(%s): No such file or directory\n' "$control_path" >&2
    exit 255
  fi
  case $op in
    check)
      if [[ ${STUB_CHECK_RC:-0} == 0 ]]; then
        printf 'Master running (pid=4242)\n' >&2
        exit 0
      fi
      printf 'master is not running\n' >&2
      exit "${STUB_CHECK_RC}"
      ;;
    exit)
      if [[ ${STUB_EXIT_RC:-0} == 0 ]]; then
        rm -f -- "$control_path"
        printf 'Exit request sent.\n' >&2
        exit 0
      fi
      exit "${STUB_EXIT_RC}"
      ;;
  esac
fi
if [[ -n ${STUB_STDERR:-} ]]; then printf '%s\n' "$STUB_STDERR" >&2; fi
if [[ -n ${STUB_STDIN_OUT:-} ]]; then cat > "${STUB_STDIN_OUT}"; fi
if [[ $starts_master == 1 && -n $control_path ]]; then
  # ssh -f leaves a control socket behind; a plain file is enough for the
  # presence checks, and ssh itself stays the authority on liveness.
  mkdir -p -- "$(dirname -- "$control_path")" 2>/dev/null
  : > "$control_path"
fi
exit "${STUB_RC:-0}"
STUB
chmod 755 "$bin/ssh"

index=0
pass=0
fail=0
ok() {
  index=$((index + 1))
  printf 'ok %d - %s\n' "$index" "$1"
  pass=$((pass + 1))
}
not_ok() {
  index=$((index + 1))
  printf 'not ok %d - %s\n' "$index" "$1"
  shift
  local line
  for line in "$@"; do printf '#   %s\n' "$line"; done
  fail=$((fail + 1))
}

expect_equal() { # desc expected actual
  if [[ "$2" == "$3" ]]; then ok "$1"; else not_ok "$1" "expected: $2" "actual:   $3"; fi
}
expect_contains() { # desc needle haystack
  if [[ "$3" == *"$2"* ]]; then ok "$1"; else not_ok "$1" "expected to contain: $2" "actual: $3"; fi
}
expect_missing() { # desc needle haystack
  if [[ "$3" != *"$2"* ]]; then ok "$1"; else not_ok "$1" "expected NOT to contain: $2" "actual: $3"; fi
}
expect_line() { # desc exact-line
  if grep -qxF -- "$2" "$log" >/dev/null 2>&1; then ok "$1"; else not_ok "$1" "missing log line: $2" "log: $(cat "$log")"; fi
}
expect_no_line() { # desc exact-line
  if grep -qxF -- "$2" "$log" >/dev/null 2>&1; then not_ok "$1" "unexpected log line: $2"; else ok "$1"; fi
}
expect_no_log_prefix() { # desc arg-prefix
  if grep -qF -- "arg=$2" "$log" >/dev/null 2>&1; then not_ok "$1" "unexpected log entry: arg=$2"; else ok "$1"; fi
}

log_value() { sed -n "s/^arg=$1//p" "$log" | tail -1; }
log_calls() { grep -c '^umask=' "$log" 2>/dev/null || true; }
last_arg() { sed -n 's/^arg=//p' "$log" | tail -1; }

case_no=0
declare -a base=()
new_case() {
  case_no=$((case_no + 1))
  log=$work/ssh-$case_no.log
  : > "$log"
  rt=$work/rt-$case_no
  kh=$work/known_hosts-$case_no
  : > "$kh"
  distro=Stub
  rt_override=""
  stdin_file=/dev/null
  unset STUB_RC STUB_CHECK_RC STUB_EXIT_RC STUB_STDERR STUB_STDIN_OUT
  base=(--profile p --user tester --host host.example --port 2222 --known-hosts-win "$kh")
}

runtime() { printf '%s' "${rt_override:-$rt}"; }

quote_cmd() { # argv -> single sh-safe string
  local out="" q a
  for a in "$@"; do
    printf -v q '%q' "$a"
    out+="${out:+ }$q"
  done
  printf '%s' "$out"
}

run_core() {
  out=$work/out-$case_no.txt
  err=$work/err-$case_no.txt
  env -i \
    HOME="$work/home" \
    PATH="$test_path" \
    PI_REMOTE_RUNTIME_DIR="$(runtime)" \
    WSL_DISTRO_NAME="$distro" \
    STUB_LOG="$log" \
    STUB_RC="${STUB_RC-}" \
    STUB_CHECK_RC="${STUB_CHECK_RC-}" \
    STUB_EXIT_RC="${STUB_EXIT_RC-}" \
    STUB_STDERR="${STUB_STDERR-}" \
    STUB_STDIN_OUT="${STUB_STDIN_OUT-}" \
    "$bash_bin" "$core" "$@" <"$stdin_file" >"$out" 2>"$err"
  rc=$?
}

strip_cr() {
  local file=$1
  tr -d '\r' <"$file" >"$file.n" && mv "$file.n" "$file"
}

# Same environment, but with a pseudo terminal, so the `start` TTY guard passes.
# script(1) merges the child's stderr into its stdout, so use pty_text for both.
run_core_pty() {
  out=$work/out-$case_no.txt
  err=$work/err-$case_no.txt
  local cmd
  cmd=$(quote_cmd env -i \
    HOME="$work/home" \
    PATH="$test_path" \
    PI_REMOTE_RUNTIME_DIR="$(runtime)" \
    WSL_DISTRO_NAME="$distro" \
    STUB_LOG="$log" \
    STUB_RC="${STUB_RC-}" \
    STUB_CHECK_RC="${STUB_CHECK_RC-}" \
    STUB_EXIT_RC="${STUB_EXIT_RC-}" \
    STUB_STDERR="${STUB_STDERR-}" \
    STUB_STDIN_OUT="${STUB_STDIN_OUT-}" \
    "$bash_bin" "$core" "$@")
  script -qec "$cmd" /dev/null <"$stdin_file" >"$out" 2>"$err"
  rc=$?
  strip_cr "$out"
  strip_cr "$err"
}

case_text() { cat "$out"; }
pty_text() { cat "$out"; }

make_socket() { # path: stand in for the control path ssh would leave behind
  : >"$1"
}

# Prepare an existing master: a verified runtime dir plus a control path marker.
existing_master() { # [distro]
  local distro_name=${1:-$distro}
  [[ -d $(runtime) ]] || mkdir -m 0700 -- "$(runtime)"
  make_socket "$(expected_socket "$distro_name" tester host.example 2222)"
}
expected_socket() { # distro user host port
  local digest
  digest=$(printf '%s|%s|%s|%s' "$1" "$2" "$3" "$4" | sha256sum | cut -d' ' -f1)
  printf '%s/%s' "$(runtime)" "${digest:0:16}"
}

# ---------------------------------------------------------------- start guard
new_case
run_core start "${base[@]}"
expect_equal "start without a TTY exits 1" 1 "$rc"
expect_contains "start guard message is on stderr" "Open start in an interactive terminal." "$(cat "$err")"
expect_equal "start guard calls no ssh" "" "$(cat "$log")"
expect_equal "start guard creates no runtime dir" "absent" "$([[ -e $rt ]] && echo present || echo absent)"

# -------------------------------------------------------- start inside a pty
new_case
STUB_RC=0
STUB_CHECK_RC=0
run_core_pty start "${base[@]}"
expect_equal "start in a pty exits 0" 0 "$rc"
expect_contains "start reports a running master" "master running (profile p, persist=30m idle timeout)" "$(pty_text)"
expect_equal "start created the runtime dir" "700" "$(stat -c %a "$rt" 2>/dev/null || echo missing)"
expect_equal "runtime dir owner" "$(id -u)" "$(stat -c %u "$rt" 2>/dev/null || echo missing)"
expect_line "umask 077 for the ssh child" "umask=0077"
expect_line "ssh runs with -F /dev/null" "arg=-F"
expect_line "-F value" "arg=/dev/null"
expect_line "master mode -M" "arg=-M"
expect_line "no remote command -N" "arg=-N"
expect_line "background -f" "arg=-f"
expect_line "ControlMaster=yes" "arg=ControlMaster=yes"
expect_line "ControlPersist default 30m" "arg=ControlPersist=30m"
expect_line "strict host key checking" "arg=StrictHostKeyChecking=yes"
expect_line "UpdateHostKeys=no" "arg=UpdateHostKeys=no"
expect_line "only keyboard-interactive,password" "arg=PreferredAuthentications=keyboard-interactive,password"
expect_line "no pubkey auth" "arg=PubkeyAuthentication=no"
expect_line "no agent forwarding" "arg=ForwardAgent=no"
expect_line "no X11 forwarding" "arg=ForwardX11=no"
expect_line "clear all forwardings" "arg=ClearAllForwardings=yes"
expect_line "keepalive interval" "arg=ServerAliveInterval=45"
expect_line "keepalive count" "arg=ServerAliveCountMax=3"
expect_line "port" "arg=2222"
expect_line "login user" "arg=tester"
expect_line "destination host" "arg=host.example"
expect_line "known_hosts points at the given file" "arg=UserKnownHostsFile=\"$kh\""
expect_equal "socket derived from identity" "$(expected_socket Stub tester host.example 2222)" "$(log_value 'ControlPath=')"
expect_equal "start connects and then verifies with -O check" 2 "$(log_calls)"

# ------------------------------------------------------------- persist values
new_case
STUB_RC=0
STUB_CHECK_RC=0
run_core_pty start "${base[@]}" --persist 30s
expect_equal "persist override exits 0" 0 "$rc"
expect_line "ControlPersist passes through verbatim" "arg=ControlPersist=30s"

new_case
run_core start "${base[@]}" --persist "30 m"
expect_equal "malformed persist exits 2" 2 "$rc"
expect_contains "malformed persist message" "--persist must be an ssh time value" "$(cat "$err")"
expect_equal "malformed persist calls no ssh" "" "$(cat "$log")"

new_case
STUB_RC=0
STUB_CHECK_RC=0
run_core_pty start "${base[@]}" --persist 1h30m
expect_equal "persist 1h30m accepted" 0 "$rc"
expect_line "ControlPersist=1h30m" "arg=ControlPersist=1h30m"

new_case
STUB_RC=0
STUB_CHECK_RC=0
run_core_pty start "${base[@]}" --persist 1d
expect_equal "persist 1d accepted" 0 "$rc"
expect_line "ControlPersist=1d" "arg=ControlPersist=1d"

new_case
run_core start "${base[@]}" --persist "1.5h"
expect_equal "persist 1.5h rejected" 2 "$rc"
expect_contains "persist 1.5h message" "--persist must be an ssh time value" "$(cat "$err")"
expect_equal "persist 1.5h calls no ssh" "" "$(cat "$log")"

new_case
run_core start "${base[@]}" --persist 1x
expect_equal "persist 1x rejected" 2 "$rc"

# ------------------------------------------- socket keyed by identity, not name
new_case
STUB_RC=0
existing_master
make_socket "$(expected_socket Stub tester other.example 2222)"
make_socket "$(expected_socket Stub tester host.example 2200)"
run_core exec "${base[@]}" -- true
same_identity_socket=$(log_value 'ControlPath=')
run_core exec --profile other-name --user tester --host host.example --port 2222 --known-hosts-win "$kh" -- true
same_socket_other_profile=$(log_value 'ControlPath=')
run_core exec --profile p --user tester --host other.example --port 2222 --known-hosts-win "$kh" -- true
other_host_socket=$(log_value 'ControlPath=')
run_core exec --profile p --user tester --host host.example --port 2200 --known-hosts-win "$kh" -- true
other_port_socket=$(log_value 'ControlPath=')
expect_equal "profile name is not part of the socket" "$same_identity_socket" "$same_socket_other_profile"
expect_equal "different host gives a different socket" yes "$([[ $same_identity_socket != "$other_host_socket" ]] && echo yes || echo no)"
expect_equal "different port gives a different socket" yes "$([[ $same_identity_socket != "$other_port_socket" ]] && echo yes || echo no)"
first_socket_name=$(basename -- "$same_identity_socket")

new_case
distro=AnotherDistro
STUB_RC=0
existing_master AnotherDistro
run_core exec "${base[@]}" -- true
other_distro_name=$(basename -- "$(log_value 'ControlPath=')")
expect_equal "distribution is part of the socket" no "$([[ $first_socket_name == "$other_distro_name" ]] && echo yes || echo no)"

# ------------------------------ reuse never creates the runtime dir or socket
new_case
STUB_RC=0
run_core exec "${base[@]}" -- true
expect_equal "exec without a runtime dir exits 1" 1 "$rc"
expect_contains "exec without a runtime dir explains the fix" "run: pi-remote start --profile p" "$(cat "$err")"
expect_equal "exec without a runtime dir calls no ssh" "" "$(cat "$log")"
expect_equal "exec never creates the runtime dir" absent "$([[ -e $rt ]] && echo present || echo absent)"

new_case
STUB_RC=0
mkdir -m 0700 "$rt"
run_core exec "${base[@]}" -- true
expect_equal "exec with a missing control path exits 1" 1 "$rc"
expect_contains "exec with a missing control path names the path" "is missing" "$(cat "$err")"
expect_equal "exec with a missing control path calls no ssh" "" "$(cat "$log")"

# ------------------------------------------------------- runtime dir hardening
new_case
rt_override=$work/loose-$case_no
mkdir -m 0755 "$rt_override"
STUB_RC=0
run_core_pty start "${base[@]}"
expect_equal "loose runtime dir is rejected" 1 "$rc"
expect_contains "loose mode message" "expected 700" "$(pty_text)"
expect_equal "loose runtime dir runs no ssh" "" "$(cat "$log")"

new_case
rt_override=$work/link-$case_no
mkdir -m 0700 "$work/target-$case_no"
ln -s "$work/target-$case_no" "$rt_override"
STUB_RC=0
run_core_pty start "${base[@]}"
expect_equal "symlinked runtime dir is rejected" 1 "$rc"
expect_contains "symlink message" "is a symlink" "$(pty_text)"
expect_equal "symlinked runtime dir runs no ssh" "" "$(cat "$log")"

new_case
rt_override=$work/missing-$case_no/parent/run
STUB_RC=0
run_core_pty start "${base[@]}"
expect_equal "missing runtime parent is rejected" 1 "$rc"
expect_contains "missing parent message" "does not exist" "$(pty_text)"
expect_equal "missing parent runs no ssh" "" "$(cat "$log")"

# ---- reuse paths verify the same properties before touching the socket ----
new_case
rt_override=$work/loose-status-$case_no
mkdir -m 0755 "$rt_override"
STUB_RC=0
run_core status "${base[@]}"
expect_equal "status with a loose runtime dir exits 1" 1 "$rc"
expect_contains "status with a loose runtime dir message" "expected 700" "$(cat "$err")"
expect_equal "status with a loose runtime dir calls no ssh" "" "$(cat "$log")"

new_case
rt_override=$work/link-stop-$case_no
mkdir -m 0700 "$work/stop-target-$case_no"
ln -s "$work/stop-target-$case_no" "$rt_override"
STUB_RC=0
run_core stop "${base[@]}"
expect_equal "stop with a symlinked runtime dir exits 1" 1 "$rc"
expect_contains "stop with a symlinked runtime dir message" "is a symlink" "$(cat "$err")"
expect_equal "stop with a symlinked runtime dir calls no ssh" "" "$(cat "$log")"

new_case
rt_override=$work/loose-exec-$case_no
mkdir -m 0755 "$rt_override"
STUB_RC=0
run_core exec "${base[@]}" -- true
expect_equal "exec with a loose runtime dir exits 1" 1 "$rc"
expect_contains "exec with a loose runtime dir message" "expected 700" "$(cat "$err")"
expect_equal "exec with a loose runtime dir calls no ssh" "" "$(cat "$log")"

new_case
run_core status "${base[@]}"
expect_equal "status without a runtime dir exits 1" 1 "$rc"
expect_equal "status without a runtime dir calls no ssh" "" "$(cat "$log")"
expect_equal "status does not create the runtime dir" absent "$([[ -e $rt ]] && echo present || echo absent)"

new_case
run_core stop "${base[@]}"
expect_equal "stop without a runtime dir calls no ssh" "" "$(cat "$log")"
expect_equal "stop does not create the runtime dir" absent "$([[ -e $rt ]] && echo present || echo absent)"

# --------------------------------------------------------------- known_hosts
# start needs the file; reuse must not.
new_case
STUB_RC=0
STUB_CHECK_RC=0
run_core_pty start --profile p --user tester --host host.example --port 2222 \
  --known-hosts-win "$work/does-not-exist"
expect_equal "missing known_hosts exits 1" 1 "$rc"
expect_contains "missing known_hosts message" "known_hosts file not found" "$(pty_text)"
expect_contains "missing known_hosts says who fixes it" "pi-remote never writes known_hosts" "$(pty_text)"
expect_equal "missing known_hosts calls no ssh" "" "$(cat "$log")"

new_case
mkdir -p "$work/dir-$case_no"
run_core_pty start --profile p --user tester --host host.example --port 2222 \
  --known-hosts-win "$work/dir-$case_no"
expect_equal "directory as known_hosts exits 1" 1 "$rc"
expect_contains "directory as known_hosts message" "not a regular file" "$(pty_text)"
expect_equal "directory as known_hosts calls no ssh" "" "$(cat "$log")"

# The TTY guard runs before start-only input checks, so the diagnostic names the
# first thing to fix instead of blaming a file that also happens to be missing.
new_case
run_core start --profile p --user tester --host host.example --port 2222 \
  --known-hosts-win "$work/does-not-exist"
expect_equal "start without a TTY exits 1 even with a bad known_hosts" 1 "$rc"
expect_contains "TTY diagnostic wins over the known_hosts error" \
  "Open start in an interactive terminal." "$(cat "$err")"
expect_missing "TTY run does not report known_hosts" "known_hosts file not found" "$(cat "$err")"
expect_equal "TTY run with bad known_hosts calls no ssh" "" "$(cat "$log")"

new_case
STUB_RC=0
STUB_CHECK_RC=0
kh_win=$(wslpath -w "$kh")
# wslpath resolves the UNC host name against WSL_DISTRO_NAME, so this case runs
# with the real distribution name instead of the synthetic one.
distro=$real_distro
run_core_pty start --profile p --user tester --host host.example --port 2222 \
  --known-hosts-win "$kh_win"
expect_equal "Windows known_hosts path accepted" 0 "$rc"
expect_line "Windows path converted to the same WSL file" "arg=UserKnownHostsFile=\"$kh\""

# Reuse with an unreadable/missing known_hosts must still work: the master is
# already authenticated, and no host key is verified for a reused channel.
new_case
mkdir -m 0700 "$rt"
make_socket "$(expected_socket Stub tester host.example 2222)"
STUB_CHECK_RC=0
run_core status --profile p --user tester --host host.example --port 2222 \
  --known-hosts-win "$work/does-not-exist"
expect_equal "status works with a missing known_hosts" 0 "$rc"
expect_contains "status still reports the master" "Master running (pid=4242)" "$(cat "$err")"

expect_no_log_prefix "reuse does not pass a known_hosts path to ssh" "UserKnownHostsFile="

new_case
mkdir -m 0700 "$rt"
make_socket "$(expected_socket Stub tester host.example 2222)"
STUB_EXIT_RC=0
run_core stop --profile p --user tester --host host.example --port 2222 \
  --known-hosts-win "$work/does-not-exist"
expect_equal "stop works with a missing known_hosts" 0 "$rc"
expect_contains "stop still closes the master" "master stopped (profile p)" "$(cat "$out")"

new_case
mkdir -m 0700 "$rt"
make_socket "$(expected_socket Stub tester host.example 2222)"
STUB_RC=0
run_core exec --profile p --user tester --host host.example --port 2222 \
  --known-hosts-win "$work/does-not-exist" -- true
expect_equal "exec reuses with a missing known_hosts" 0 "$rc"
expect_line "exec reuses the socket" "arg=ControlPath=$(expected_socket Stub tester host.example 2222)"

new_case
mkdir -m 0700 "$rt"
make_socket "$(expected_socket Stub tester host.example 2222)"
STUB_CHECK_RC=0
run_core status --profile p --user tester --host host.example --port 2222
expect_equal "status runs without --known-hosts-win" 0 "$rc"

# --------------------------------------------------- distribution expectation
new_case
distro=NotTheOne
STUB_RC=0
run_core start "${base[@]}" --expect-distribution Stub
expect_equal "wrong distribution exits 1" 1 "$rc"
expect_contains "wrong distribution message" "refusing to use or create a channel in another distribution" "$(cat "$err")"
expect_equal "wrong distribution calls no ssh" "" "$(cat "$log")"

new_case
distro=Stub
STUB_RC=0
STUB_CHECK_RC=0
run_core_pty start "${base[@]}" --expect-distribution Stub
expect_equal "matching distribution proceeds" 0 "$rc"

# ------------------------------------------------------------------- exec
new_case
STUB_RC=0
existing_master
payload=$work/payload-$case_no.bin
printf '\000\001\002\377\r\nbinary\000tail' >"$payload"
captured=$work/captured-$case_no.bin
STUB_STDIN_OUT=$captured
stdin_file=$payload
run_core exec "${base[@]}" -- cat
expect_equal "exec propagates exit 0" 0 "$rc"
if cmp -s "$payload" "$captured"; then ok "stdin payload reaches the remote command byte for byte"; else not_ok "stdin payload reaches the remote command byte for byte"; fi
expect_equal "exec output stays empty" "" "$(case_text)"
expect_line "exec is non-interactive -T" "arg=-T"
expect_line "exec uses BatchMode" "arg=BatchMode=yes"
expect_line "exec forbids new connections" "arg=ProxyCommand=false"
expect_line "exec never becomes a master" "arg=ControlMaster=no"
expect_line "exec reuses the same socket" "arg=ControlPath=$(expected_socket Stub tester host.example 2222)"
expect_no_line "exec does not use -M" "arg=-M"
expect_no_line "exec does not use -f" "arg=-f"
expect_no_line "exec does not use -N" "arg=-N"

new_case
STUB_RC=42
STUB_STDERR="remote said no"
existing_master
run_core exec "${base[@]}" -- false
expect_equal "exec returns the remote exit code" 42 "$rc"
expect_contains "exec keeps remote stderr" "remote said no" "$(cat "$err")"

new_case
STUB_RC=255
existing_master
run_core exec "${base[@]}" -- true
expect_equal "exec with an unusable control path returns 255" 255 "$rc"
expect_contains "exec 255 explains the fix" "run: pi-remote start --profile p" "$(cat "$err")"
expect_contains "exec 255 states both possibilities" "ssh could not use the channel or the remote command itself exited 255" "$(cat "$err")"
expect_missing "exec 255 does not blame ssh alone" "ssh exit 255" "$(cat "$err")"
expect_missing "exec 255 does not assert a dead master" "master is not running" "$(cat "$err")"
expect_missing "exec 255 does not claim the command did not run" "not known to have run" "$(cat "$err")"

new_case
run_core exec "${base[@]}" --
expect_equal "exec without a command exits 2" 2 "$rc"
expect_contains "exec without a command explains usage" "exec requires a command" "$(cat "$err")"
expect_equal "exec without a command calls no ssh" "" "$(cat "$log")"

new_case
STUB_RC=0
existing_master
run_core exec "${base[@]}" -- printf '%s\n' 'a b' "it's" '' 
expect_equal "quoted argv exits 0" 0 "$rc"
expect_equal "argv is quoted for the remote shell" \
  "'printf' '%s\\n' 'a b' 'it'\\''s' ''" "$(last_arg)"

# ------------------------------------------------------------------- status
new_case
run_core status "${base[@]}"
expect_equal "status without a socket exits 1" 1 "$rc"
expect_contains "status without a socket explains the fix" "run: pi-remote start --profile p" "$(cat "$err")"
expect_equal "status without a socket calls no ssh" "" "$(cat "$log")"

new_case
mkdir -m 0700 "$rt"
make_socket "$(expected_socket Stub tester host.example 2222)"
STUB_CHECK_RC=0
run_core status "${base[@]}"
expect_equal "status with a live master exits 0" 0 "$rc"
expect_contains "status passes ssh -O check output through" "Master running (pid=4242)" "$(cat "$err")"
expect_contains "status reports the profile" "master running (profile p)" "$(cat "$out")"
expect_no_line "status does not create a master" "arg=-M"

new_case
mkdir -m 0700 "$rt"
make_socket "$(expected_socket Stub tester host.example 2222)"
STUB_CHECK_RC=255
run_core status "${base[@]}"
expect_equal "status with a dead master exits 255" 255 "$rc"
expect_contains "status with a dead master explains the fix" "run: pi-remote start --profile p" "$(cat "$err")"

# --------------------------------------------------------------------- stop
new_case
run_core stop "${base[@]}"
expect_equal "stop without a socket exits 1" 1 "$rc"
expect_contains "stop without a socket says nothing to stop" "nothing to stop" "$(cat "$err")"
expect_equal "stop without a socket calls no ssh" "" "$(cat "$log")"

new_case
mkdir -m 0700 "$rt"
make_socket "$(expected_socket Stub tester host.example 2222)"
STUB_EXIT_RC=0
run_core stop "${base[@]}"
expect_equal "stop exits 0" 0 "$rc"
expect_contains "stop passes ssh output through" "Exit request sent." "$(cat "$err")"
expect_contains "stop reports the profile" "master stopped (profile p)" "$(cat "$out")"
expect_equal "stop removes the control path" absent "$([[ -e $rt/$(basename "$(expected_socket Stub tester host.example 2222)") ]] && echo present || echo absent)"

# ------------------------------------------------- start when already running
new_case
mkdir -m 0700 "$rt"
make_socket "$(expected_socket Stub tester host.example 2222)"
STUB_CHECK_RC=0
run_core_pty start "${base[@]}"
expect_equal "start with a live master exits 0" 0 "$rc"
expect_contains "start with a live master says so" "master already running" "$(pty_text)"
expect_equal "start with a live master opens no second connection" 1 "$(log_calls)"

# -------------------------------------------------------------- help output
new_case
run_core --help
expect_equal "core --help exits 0" 0 "$rc"
expect_contains "core --help documents the socket scheme" "sha256" "$(cat "$out")"

new_case
run_core bogus
expect_equal "unknown subcommand exits 2" 2 "$rc"

printf '# %d passed, %d failed\n' "$pass" "$fail"
[[ $fail == 0 ]]
