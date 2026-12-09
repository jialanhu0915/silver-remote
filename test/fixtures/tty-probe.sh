#!/usr/bin/env bash
# Manual no-network probe for the Windows -> WSL -> kernel path. It replaces the
# kernel script (via PI_REMOTE_CORE_SCRIPT) so that `pi-remote start` can be
# checked in a real Windows terminal without touching ssh.
#
# Expected from an interactive Windows terminal:
#   TTY-OK stdin=tty stdout=tty
#   profile=<name> user=<user> host=<host> port=<port> known_hosts=<win path> persist=<value> expect_distribution=<dist>
printf 'TTY-%s stdin=%s stdout=%s\n' \
  "$([[ -t 0 && -t 1 ]] && echo OK || echo NO)" \
  "$([[ -t 0 ]] && echo tty || echo pipe)" \
  "$([[ -t 1 ]] && echo tty || echo pipe)"

profile=""
user=""
host=""
port=""
persist=""
known_hosts=""
expect_distribution=""
while (( $# > 0 )); do
  case $1 in
    --profile) profile=${2-}; shift 2 ;;
    --user) user=${2-}; shift 2 ;;
    --host) host=${2-}; shift 2 ;;
    --port) port=${2-}; shift 2 ;;
    --persist) persist=${2-}; shift 2 ;;
    --known-hosts-win) known_hosts=${2-}; shift 2 ;;
    --expect-distribution) expect_distribution=${2-}; shift 2 ;;
    *) shift ;;
  esac
done

printf 'profile=%s user=%s host=%s port=%s known_hosts=%s persist=%s expect_distribution=%s\n' \
  "$profile" "$user" "$host" "$port" "$known_hosts" "$persist" "${expect_distribution:-<wsl default>}"
