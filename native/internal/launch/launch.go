//go:build windows

// Package launch is the foreground side of the prototype: it asks a human for
// the password, starts the detached holder, and talks to it over the local
// control channel. It never opens an SSH connection itself.
package launch

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/windows"

	"github.com/silver-pi-plugin/silver-remote/native/internal/config"
	"github.com/silver-pi-plugin/silver-remote/native/internal/ipc"
)

const (
	// readyTimeout bounds how long `start` waits for the holder to report a
	// successful login. A remote host can be slow, but a silent holder must not
	// hang the command forever.
	readyTimeout = 60 * time.Second
	// stopTimeout bounds how long `stop` waits for the holder to confirm that
	// the SSH connection is closed.
	stopTimeout = 30 * time.Second
)

// HolderArgs is exactly what the detached process is started with. The password
// is not part of it: it reaches the holder on an inherited anonymous pipe.
func HolderArgs(configPath, profileName, persist string) []string {
	args := []string{"holder", "--config", configPath, "--profile", profileName}
	if persist != "" {
		args = append(args, "--persist", persist)
	}
	return args
}

// StartOptions describes one `start`.
type StartOptions struct {
	// Exe is the pi-remote executable that provides the internal holder
	// subcommand. Normally the running executable.
	Exe        string
	ConfigPath string
	Profile    config.Profile
	// Persist is the effective timeout for this holder. It is passed explicitly
	// so a start override survives after the launcher exits.
	Persist string
	// Password is handed to the detached holder in memory, over a private
	// pipe, and is never written anywhere.
	Password string
	// Out receives progress lines (normally stderr).
	Out io.Writer
}

// Start launches the detached holder and waits until it reports that the SSH
// connection is authenticated and the control channel exists. The holder keeps
// running after this process exits; closing the console does not stop it.
func Start(opts StartOptions) (pid int, err error) {
	out := opts.Out
	if out == nil {
		out = io.Discard
	}
	passwordIn, passwordOut, err := os.Pipe()
	if err != nil {
		return 0, err
	}
	statusIn, statusOut, err := os.Pipe()
	if err != nil {
		passwordIn.Close()
		passwordOut.Close()
		return 0, err
	}
	diagIn, diagOut, err := os.Pipe()
	if err != nil {
		passwordIn.Close()
		passwordOut.Close()
		statusIn.Close()
		statusOut.Close()
		return 0, err
	}
	defer func() {
		passwordIn.Close()
		passwordOut.Close()
		statusIn.Close()
		statusOut.Close()
		diagIn.Close()
		diagOut.Close()
	}()

	persist := opts.Persist
	if persist == "" {
		persist = opts.Profile.Persist
	}
	command := exec.Command(opts.Exe, HolderArgs(opts.ConfigPath, opts.Profile.Name, persist)...)
	command.Stdin = passwordIn
	command.Stdout = statusOut
	command.Stderr = diagOut
	command.SysProcAttr = &syscall.SysProcAttr{
		// No console, own process group: the holder survives the console that
		// started it, and Ctrl+C in a watcher is never delivered to it.
		CreationFlags: windows.DETACHED_PROCESS | windows.CREATE_NEW_PROCESS_GROUP,
		HideWindow:    true,
	}
	if err := command.Start(); err != nil {
		return 0, fmt.Errorf("start holder: %w", err)
	}
	holderPID := command.Process.Pid
	// The child owns these now.
	passwordIn.Close()
	statusOut.Close()
	diagOut.Close()

	started := true
	defer func() {
		if started {
			_ = command.Process.Kill()
			_ = command.Process.Release()
		}
	}()

	if _, err := io.WriteString(passwordOut, opts.Password+"\n"); err != nil {
		return 0, fmt.Errorf("hand the password to the holder: %w", err)
	}
	passwordOut.Close()

	line, err := readLine(statusIn, readyTimeout)
	if err != nil {
		return 0, fmt.Errorf("holder did not report readiness: %w%s", err, diagText(diagIn))
	}
	switch {
	case line == "READY":
	case strings.HasPrefix(line, "ERROR "):
		return 0, fmt.Errorf("holder refused to start: %s%s", strings.TrimPrefix(line, "ERROR "), diagText(diagIn))
	default:
		return 0, fmt.Errorf("unexpected holder message %q%s", line, diagText(diagIn))
	}

	started = false
	_ = command.Process.Release()
	return holderPID, nil
}

func readLine(r io.Reader, timeout time.Duration) (string, error) {
	type result struct {
		line string
		err  error
	}
	lines := make(chan result, 1)
	go func() {
		line, err := bufio.NewReader(r).ReadString('\n')
		lines <- result{line: strings.TrimRight(line, "\r\n"), err: err}
	}()
	select {
	case res := <-lines:
		return res.line, res.err
	case <-time.After(timeout):
		return "", fmt.Errorf("no answer within %s", timeout)
	}
}

// diagText collects the holder's stderr after it failed. The holder exits on
// failure, so the read ends at EOF.
func diagText(r io.Reader) string {
	full := make(chan string, 1)
	go func() {
		buf, _ := io.ReadAll(io.LimitReader(r, 8*1024))
		full <- strings.TrimSpace(string(buf))
	}()
	select {
	case text := <-full:
		if text == "" {
			return ""
		}
		return ": " + strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", " "), "\n", " ")
	case <-time.After(500 * time.Millisecond):
		return ""
	}
}

// Watch prints the holder's events until the session stops. Closing the console
// only kills this watcher; the holder stays detached. Ctrl+C (ctx cancelled)
// requests a stop on a separate control connection so the session ends with it.
func Watch(ctx context.Context, profile config.Profile, out, errOut io.Writer) int {
	name := ipc.PipeName(profile.User, profile.Host, profile.Port)
	conn, err := ipc.Dial(name)
	if err != nil {
		reportNoSession(err, profile, errOut)
		return 1
	}
	defer conn.Close()
	if err := conn.WriteJSON(ipc.Request{Op: ipc.OpWatch}); err != nil {
		fmt.Fprintf(errOut, "pi-remote: cannot request the event stream: %v\n", err)
		return 1
	}

	type frame struct {
		event ipc.Event
		err   error
	}
	frames := make(chan frame)
	done := make(chan struct{})
	defer close(done)
	go func() {
		for {
			var event ipc.Event
			err := conn.ReadJSON(&event)
			select {
			case frames <- frame{event: event, err: err}:
			case <-done:
				return
			}
			if err != nil {
				return
			}
		}
	}()

	interrupts := ctx.Done()
	var stopOnce sync.Once
	for {
		select {
		case next := <-frames:
			if next.err != nil {
				fmt.Fprintf(errOut, "pi-remote: session lost: %v; the prototype does not reconnect\n", next.err)
				return 1
			}
			if next.event.Event == ipc.EventStopped {
				printEvent(out, next.event)
				return 0
			}
			printEvent(out, next.event)
		case <-interrupts:
			interrupts = nil
			stopOnce.Do(func() {
				fmt.Fprintln(out, "pi-remote: Ctrl+C: stopping this session (the holder closes SSH before it reports)")
				go func() {
					if err := Stop(profile); err != nil {
						fmt.Fprintf(errOut, "pi-remote: stop failed: %v\n", err)
					}
				}()
			})
		}
	}
}

// Stop asks the holder to reject new work, close SSH, and then report. It
// returns nil only after the holder confirmed the connection is closed.
// Status checks the existing local holder only. It never reads known_hosts or
// opens an SSH connection.
func Status(profile config.Profile) error {
	conn, err := ipc.Dial(ipc.PipeName(profile.User, profile.Host, profile.Port))
	if err != nil {
		if errors.Is(err, ipc.ErrNoSession) {
			return fmt.Errorf("%w for profile '%s' (%s)", ipc.ErrNoSession, profile.Name, profile.Target())
		}
		return fmt.Errorf("cannot query session for profile '%s' (%s): %w", profile.Name, profile.Target(), err)
	}
	defer conn.Close()
	if err := conn.WriteJSON(ipc.Request{Op: ipc.OpStatus}); err != nil {
		return fmt.Errorf("cannot query session status: %w", err)
	}
	var event ipc.Event
	if err := conn.ReadJSON(&event); err != nil {
		return fmt.Errorf("cannot read session status: %w", err)
	}
	if event.Event != ipc.EventStatus || !event.Running {
		return fmt.Errorf("session for profile '%s' (%s) is unavailable", profile.Name, profile.Target())
	}
	return nil
}

func Stop(profile config.Profile) error {
	name := ipc.PipeName(profile.User, profile.Host, profile.Port)
	conn, err := ipc.Dial(name)
	// Busy is reported before sending any request. Only stop may use the
	// reserved listener, and both paths verify the server's identity.
	if errors.Is(err, ipc.ErrBusy) {
		conn, err = ipc.Dial(ipc.StopPipeName(profile.User, profile.Host, profile.Port))
	}
	if err != nil {
		if errors.Is(err, ipc.ErrNoSession) {
			return fmt.Errorf("no session for profile '%s' (%s); run: pi-remote start --profile %s", profile.Name, profile.Target(), profile.Name)
		}
		return err
	}
	defer conn.Close()
	if err := conn.WriteJSON(ipc.Request{Op: ipc.OpStop}); err != nil {
		return fmt.Errorf("cannot request a stop: %w", err)
	}
	confirmed := make(chan error, 1)
	go func() {
		for {
			var event ipc.Event
			if err := conn.ReadJSON(&event); err != nil {
				confirmed <- fmt.Errorf("the holder went away before confirming the disconnect: %w", err)
				return
			}
			if event.Event == ipc.EventStopped {
				confirmed <- nil
				return
			}
		}
	}()
	select {
	case err := <-confirmed:
		return err
	case <-time.After(stopTimeout):
		return fmt.Errorf("the holder did not confirm the disconnect within %s", stopTimeout)
	}
}

func reportNoSession(err error, profile config.Profile, errOut io.Writer) {
	if errors.Is(err, ipc.ErrNoSession) {
		fmt.Fprintf(errOut, "pi-remote: no session for profile '%s' (%s); run: pi-remote start --profile %s\n",
			profile.Name, profile.Target(), profile.Name)
		return
	}
	fmt.Fprintf(errOut, "pi-remote: cannot reach the session for profile '%s' (%s): %v\n", profile.Name, profile.Target(), err)
}
