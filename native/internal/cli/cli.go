//go:build windows

// Package cli is the command line front end of the native prototype. It owns
// argument parsing, config resolution and the exit codes; connection work lives
// in package session (holder) and package launch (foreground commands).
package cli

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/signal"
	"strings"

	"github.com/silver-pi-plugin/silver-remote/native/internal/config"
	"github.com/silver-pi-plugin/silver-remote/native/internal/ipc"
	"github.com/silver-pi-plugin/silver-remote/native/internal/launch"
	"github.com/silver-pi-plugin/silver-remote/native/internal/session"
)

// Exit codes match the existing front end: 0 success, 1 runtime failure,
// 2 usage error, and exec passes the remote status through unchanged.
const (
	ExitOK      = 0
	ExitFailure = 1
	ExitUsage   = 2
	Version     = "pi-remote-native 0.1.0"
)

const usage = `pi-remote (native Windows prototype) - one SSH connection, reused locally

Usage:
  pi-remote start [--profile NAME] [--persist TIME]
  pi-remote status [--profile NAME]
  pi-remote watch [--profile NAME]
  pi-remote exec  [--profile NAME] -- COMMAND [ARG...]
  pi-remote stop  [--profile NAME]
  pi-remote --help

Commands:
  start   Ask for the password on this console (no echo), verify the host key
          against the profile's known_hosts file, open one SSH connection, and
          return once the detached holder is ready. Requires an interactive console.
  status  Query the existing holder without opening an SSH connection. Exit 0
          when it is running, or non-zero when it is unavailable.
  watch   Print the holder's events: the commands that are running now, the ones
          that start or finish, and the end of the session. Safe to run at any
          time; a late watcher first receives the commands already running.
  exec    Run one command through the existing connection. Never opens a
          connection, never retries. Returns the remote exit status. An incomplete
          stream or unknown status produces a diagnostic and exits 255.
  stop    Reject new commands, close SSH, and report only after the connection
          is closed. Works while a command or a watcher is active.

Options:
  --profile NAME   Profile from config.toml. Default: default_profile, or the
                   only defined profile. The target (user@host:port) is always
                   taken from the profile; no ssh_config alias and no local user
                   name is used.
  --persist TIME   start only. Override this start's idle timeout (ssh time
                   syntax, or yes/no); it is passed to the detached holder.
  --               Ends option parsing for exec; everything after it is argv.

Config: config.toml beside this executable, or the file named by
PI_REMOTE_CONFIG. Format: config.example.toml (default_profile, profiles with
user/host/port/known_hosts/persist). No APPDATA, no state directory, no logs.

Semantics of this prototype (differs from the WSL version):
  * One TCP connection and one authentication per session. exec, watch and stop
    reuse it through a local named pipe; the prototype never reconnects, never
    retries, and never falls back to a non-native path.
  * The password is typed on a terminal, kept in memory, and handed to the
    detached holder over a private inherited pipe. It is never in argv, the
    environment, a file, an event, or the named pipe.
  * The host key is checked with the profile's known_hosts before any password
    is sent; an unknown or changed key aborts the start.
  * Ctrl+C in watch stops that session. Closing the console does not: it
    only detaches the watcher and the holder keeps the connection until stop,
    the idle timeout, or the connection dies.
  * persist is an idle timeout, used as configured: yes disables it, no expires
    as soon as nothing is running and no watcher is attached, 30m/1h30m are
    durations. A running session cannot change it; stop and start again.
  * No PTY: exec runs a plain SSH command channel, streams stdin through EOF,
    and forwards stdout/stderr separately as raw bytes. Interactive programs are
    not supported; output is not available through watch either.
  * Everything after -- is single-quoted per argument and handed to the remote
    shell as one command string, exactly like the WSL front end (a
    POSIX-compatible remote shell is assumed; argv boundaries are preserved by
    quoting, not by re-parsing).
  * stop closes the connection. It does not claim the remote process was
    killed: a command that was running ends with an unknown status (255).
`

type invocation struct {
	command    string
	profile    string
	execArgv   []string
	configPath string
	persist    string
	help       bool
	version    bool
}

func parse(argv []string) (invocation, error) {
	if len(argv) == 0 {
		return invocation{}, fmt.Errorf("missing command")
	}
	args := append([]string(nil), argv...)
	parsed := invocation{command: args[0]}
	switch parsed.command {
	case "start", "status", "watch", "exec", "stop", "holder":
	case "--version":
		return invocation{version: true}, nil
	case "--help", "-h", "help":
		parsed.help = true
		parsed.command = ""
		return parsed, nil
	default:
		return invocation{}, fmt.Errorf("unknown command '%s'", parsed.command)
	}
	args = args[1:]

	terminated := false
	for len(args) > 0 {
		arg := args[0]
		args = args[1:]
		if terminated {
			parsed.execArgv = append(parsed.execArgv, arg)
			continue
		}
		switch {
		case arg == "--":
			terminated = true
		case arg == "--help" || arg == "-h":
			parsed.help = true
		case arg == "--profile":
			value, rest, err := takeValue(args, "--profile")
			if err != nil {
				return invocation{}, err
			}
			parsed.profile, args = value, rest
		case arg == "--persist":
			if parsed.command != "start" && parsed.command != "holder" {
				return invocation{}, fmt.Errorf("--persist is only valid for 'start'")
			}
			value, rest, err := takeValue(args, "--persist")
			if err != nil {
				return invocation{}, err
			}
			if _, _, err := config.ParseIdle(value); err != nil {
				return invocation{}, fmt.Errorf("invalid --persist value %q: %w", value, err)
			}
			parsed.persist, args = value, rest
		case arg == "--config":
			if parsed.command != "holder" {
				return invocation{}, fmt.Errorf("--config is internal to the holder")
			}
			value, rest, err := takeValue(args, "--config")
			if err != nil {
				return invocation{}, err
			}
			parsed.configPath, args = value, rest
		case strings.HasPrefix(arg, "-"):
			return invocation{}, fmt.Errorf("unknown option '%s' for '%s'", arg, parsed.command)
		default:
			if parsed.command != "exec" {
				return invocation{}, fmt.Errorf("unexpected argument '%s' for '%s'", arg, parsed.command)
			}
			// The first non-option token starts the command; everything after
			// it belongs to the command, so remote flags survive.
			parsed.execArgv = append(parsed.execArgv, arg)
			terminated = true
		}
	}
	if parsed.help {
		return parsed, nil
	}
	if parsed.command == "exec" && len(parsed.execArgv) == 0 {
		return invocation{}, fmt.Errorf("exec requires a command: pi-remote exec --profile NAME -- COMMAND [ARG...]")
	}
	if parsed.command == "holder" && (parsed.configPath == "" || parsed.profile == "") {
		return invocation{}, fmt.Errorf("the internal holder needs --config and --profile")
	}
	return parsed, nil
}

func takeValue(args []string, option string) (string, []string, error) {
	if len(args) == 0 {
		return "", nil, fmt.Errorf("%s requires a value", option)
	}
	if args[0] == "" {
		return "", nil, fmt.Errorf("%s requires a non-empty value", option)
	}
	return args[0], args[1:], nil
}

// Main runs one command and returns the process exit code.
func Main(argv []string) int {
	parsed, err := parse(argv)
	if err != nil {
		fmt.Fprintf(os.Stderr, "pi-remote: %v\n", err)
		fmt.Fprintln(os.Stderr, "pi-remote: run 'pi-remote --help' for usage.")
		return ExitUsage
	}
	if parsed.version {
		fmt.Println(Version)
		return ExitOK
	}
	if parsed.help {
		fmt.Print(usage)
		return ExitOK
	}
	if parsed.command == "holder" {
		return runHolder(parsed)
	}

	executable, err := os.Executable()
	if err != nil {
		fmt.Fprintf(os.Stderr, "pi-remote: cannot resolve this executable: %v\n", err)
		return ExitFailure
	}
	configPath := config.Path(os.Getenv(config.EnvPath), executable)
	cfg, err := config.Load(configPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "pi-remote: %v\n", err)
		return ExitFailure
	}
	profile, err := cfg.Resolve(parsed.profile, parsed.command == "start")
	if err != nil {
		fmt.Fprintf(os.Stderr, "pi-remote: %v\n", err)
		return ExitFailure
	}

	switch parsed.command {
	case "start":
		if parsed.persist != "" {
			profile.Persist = parsed.persist
		}
		return runStart(executable, configPath, profile)
	case "status":
		if err := launch.Status(profile); err != nil {
			fmt.Fprintf(os.Stderr, "pi-remote: %v\n", err)
			return ExitFailure
		}
		return ExitOK
	case "watch":
		return watch(profile)
	case "exec":
		return launch.Exec(profile, parsed.execArgv, os.Stdin, os.Stdout, os.Stderr)
	case "stop":
		if err := launch.Stop(profile); err != nil {
			fmt.Fprintf(os.Stderr, "pi-remote: %v\n", err)
			return ExitFailure
		}
		fmt.Printf("pi-remote: session for profile '%s' (%s) stopped; ssh disconnected before this was reported\n", profile.Name, profile.Target())
		return ExitOK
	}
	fmt.Fprintf(os.Stderr, "pi-remote: unhandled command '%s'\n", parsed.command)
	return ExitUsage
}

func runStart(executable, configPath string, profile config.Profile) int {
	if err := launch.Status(profile); err == nil {
		fmt.Printf("pi-remote: session for profile '%s' is already running\n", profile.Name)
		return ExitOK
	} else if !errors.Is(err, ipc.ErrNoSession) {
		fmt.Fprintf(os.Stderr, "pi-remote: %v\n", err)
		return ExitFailure
	}
	if profile.WSLDistribution != "" {
		fmt.Fprintf(os.Stderr, "pi-remote: note: profile '%s' sets wsl_distribution, which the native prototype ignores\n", profile.Name)
	}
	password, err := launch.ReadPassword(fmt.Sprintf("password for %s: ", profile.Target()), os.Stdout)
	if err != nil {
		fmt.Fprintf(os.Stderr, "pi-remote: %v\n", err)
		return ExitFailure
	}
	pid, err := launch.Start(launch.StartOptions{
		Exe:        executable,
		ConfigPath: configPath,
		Profile:    profile,
		Password:   password,
		Persist:    profile.Persist,
		Out:        os.Stderr,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "pi-remote: %v\n", err)
		return ExitFailure
	}
	fmt.Printf("pi-remote: connected to %s (profile '%s', holder pid %d, session %s)\n",
		profile.Target(), profile.Name, pid, ipc.SessionID(profile.User, profile.Host, profile.Port))
	fmt.Println("pi-remote: holder is ready; run 'pi-remote watch' to observe this session")
	return ExitOK
}

func watch(profile config.Profile) int {
	ctx, stopSignals := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stopSignals()
	return launch.Watch(ctx, profile, os.Stdout, os.Stderr)
}

// runHolder is the detached process started by `start`. It reads the password
// from the inherited anonymous pipe (never argv, never the environment) and
// reports readiness on the inherited status pipe.
func runHolder(parsed invocation) int {
	cfg, err := config.Load(parsed.configPath)
	if err != nil {
		return holderFailed(err)
	}
	profile, err := cfg.Resolve(parsed.profile, true)
	if err != nil {
		return holderFailed(err)
	}
	if parsed.persist != "" {
		profile.Persist = parsed.persist
	}
	password, err := readPasswordLine(os.Stdin)
	if err != nil {
		return holderFailed(fmt.Errorf("cannot read the password from the launcher: %w", err))
	}
	if password == "" {
		return holderFailed(fmt.Errorf("the launcher supplied an empty password"))
	}
	ready := func() error {
		if _, err := io.WriteString(os.Stdout, "READY\n"); err != nil {
			return fmt.Errorf("report readiness: %w", err)
		}
		// The launcher reads exactly one line; nothing else can be reported
		// there, and no log file replaces it.
		return os.Stdout.Close()
	}
	if err := session.Run(session.Options{Profile: profile, Password: password, Ready: ready}); err != nil {
		return holderFailed(err)
	}
	return ExitOK
}

func readPasswordLine(r io.Reader) (string, error) {
	line, err := bufio.NewReader(r).ReadString('\n')
	if err != nil && line == "" {
		return "", err
	}
	return strings.TrimRight(line, "\r\n"), nil
}

func holderFailed(err error) int {
	fmt.Fprintf(os.Stdout, "ERROR %s\n", oneLine(err.Error()))
	_ = os.Stdout.Close()
	return ExitFailure
}

func oneLine(text string) string {
	replaced := strings.NewReplacer("\r\n", " ", "\n", " ", "\r", " ")
	text = replaced.Replace(text)
	if len(text) > 512 {
		text = text[:512]
	}
	return text
}
