//go:build windows

// Package integration drives the built pi-remote executable against a synthetic
// SSH server on the real Win32 loopback interface. Nothing here touches a real
// host: the fixture only understands fixed probe commands.
package integration

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	"github.com/silver-pi-plugin/silver-remote/native/internal/config"
	"github.com/silver-pi-plugin/silver-remote/native/internal/launch"
	"github.com/silver-pi-plugin/silver-remote/native/internal/sshtest"
)

const (
	testUser       = "probe"
	testPassword   = "loopback-fixture-only"
	profileName    = "loop"
	defaultPersist = "30m"
)

var (
	buildOnce sync.Once
	buildPath string
	buildErr  error
)

// TestVersionAndStatus exercises the public process against the loopback fixture.
// Version is config-free; status only queries the existing local holder and does
// not create another SSH connection.
func TestVersionAndStatus(t *testing.T) {
	f := newFixture(t, defaultPersist)

	version := exec.Command(f.exe, "--version")
	output, err := version.Output()
	if err != nil {
		t.Fatalf("--version: %v", err)
	}
	if got := string(output); got != "pi-remote-native 0.1.0\n" {
		t.Fatalf("--version output = %q", got)
	}

	if code, _, stderr := f.run(10*time.Second, "status", "--profile", profileName); code == 0 || !strings.Contains(stderr, "no session") {
		t.Fatalf("status before start: exit=%d stderr=%q", code, stderr)
	}
	pid, err := launch.Start(launch.StartOptions{Exe: f.exe, ConfigPath: f.configPath, Profile: f.profile, Password: testPassword})
	if err != nil {
		t.Fatal(err)
	}
	f.holderPID = pid
	if err := f.server.WaitAuth(1, 20*time.Second); err != nil {
		t.Fatal(err)
	}
	if code, _, stderr := f.run(10*time.Second, "status", "--profile", profileName); code != 0 || stderr != "" {
		t.Fatalf("status while connected: exit=%d stderr=%q", code, stderr)
	}
	if tcp, auth, _ := f.server.Counts(); tcp != 1 || auth != 1 {
		t.Fatalf("status opened SSH connection: tcp=%d auth=%d", tcp, auth)
	}
	if code, _, stderr := f.run(20*time.Second, "stop", "--profile", profileName); code != 0 {
		t.Fatalf("stop: exit=%d stderr=%q", code, stderr)
	}
	if code, _, stderr := f.run(10*time.Second, "status", "--profile", profileName); code == 0 {
		t.Fatalf("status after stop unexpectedly succeeded: stderr=%q", stderr)
	}
}

// TestPackagedCLI drives the Node entry and the matching, installed helper.
func TestPackagedCLI(t *testing.T) {
	entry := os.Getenv("PI_REMOTE_TEST_PACKAGE_CLI")
	if entry == "" {
		t.Skip("set PI_REMOTE_TEST_PACKAGE_CLI and PI_REMOTE_NATIVE_EXE to a staged release")
	}
	f := newFixture(t, defaultPersist)
	run := func(input []byte, code int, args ...string) ([]byte, []byte) {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), 6*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, "node", append([]string{entry}, args...)...)
		cmd.Env = append(os.Environ(), "PI_REMOTE_CONFIG="+f.configPath)
		cmd.Stdin = bytes.NewReader(input)
		var out, diagnostic bytes.Buffer
		cmd.Stdout, cmd.Stderr = &out, &diagnostic
		err := cmd.Run()
		if cmd.ProcessState == nil || cmd.ProcessState.ExitCode() != code {
			t.Fatalf("%v: %v, out=%q err=%q", args, err, out.Bytes(), diagnostic.Bytes())
		}
		return out.Bytes(), diagnostic.Bytes()
	}
	run(nil, 1, "status")
	_, diagnostic := run(nil, 1, "start", "--persist", "1h")
	if !bytes.Contains(diagnostic, []byte("interactive console")) {
		t.Fatalf("start diagnostic %q", diagnostic)
	}
	pid, err := launch.Start(launch.StartOptions{Exe: os.Getenv("PI_REMOTE_NATIVE_EXE"), ConfigPath: f.configPath, Profile: f.profile, Password: testPassword})
	if err != nil {
		t.Fatal(err)
	}
	f.holderPID = pid
	run(nil, 0, "start", "--persist", "1s")
	run(nil, 0, "status")
	payload := []byte{0x70, 0, 0xff, 13, 10, 0x72, 0x80}
	run(payload, 0, "exec", "--", sshtest.CommandStore)
	got, stderr := run(nil, 0, "exec", "--", sshtest.CommandLoad)
	if !bytes.Equal(f.server.StoredFile(), payload) || !bytes.Equal(got, payload) || len(stderr) != 0 {
		t.Fatalf("store/load mismatch: fixture=%x stdout=%x stderr=%x", f.server.StoredFile(), got, stderr)
	}
	got, stderr = run(nil, 255, "exec", "--", "probe-exit-255")
	if !bytes.Equal(got, []byte{0, 255}) || !bytes.Equal(stderr, []byte{254, 0}) {
		t.Fatalf("exit 255: %x %x", got, stderr)
	}
	watch := exec.Command("node", entry, "watch")
	watch.Env = append(os.Environ(), "PI_REMOTE_CONFIG="+f.configPath)
	var events syncBuffer
	watch.Stdout = &events
	if err := watch.Start(); err != nil {
		t.Fatal(err)
	}
	defer watch.Process.Kill()
	watchDone := make(chan error, 1)
	go func() { watchDone <- watch.Wait() }()
	waitFor(t, 4*time.Second, "public watch snapshot", func() bool { return strings.Contains(events.String(), "watching profile") })
	run(nil, 0, "stop")
	select {
	case err := <-watchDone:
		if err != nil || !strings.Contains(events.String(), "disconnected") {
			t.Fatalf("watch shutdown: %v %q", err, events.String())
		}
	case <-time.After(4 * time.Second):
		t.Fatal("watch did not exit after stop")
	}
	run(nil, 1, "status")
	if tcp, auth, _ := f.server.Counts(); tcp != 1 || auth != 1 {
		t.Fatalf("tcp=%d auth=%d", tcp, auth)
	}
}

func TestPackagedMCPToPublicCLI(t *testing.T) {
	entry := os.Getenv("PI_REMOTE_TEST_PACKAGE_MCP")
	if entry == "" {
		t.Skip("set PI_REMOTE_TEST_PACKAGE_MCP to a staged release")
	}
	f := newFixture(t, defaultPersist)
	pid, err := launch.Start(launch.StartOptions{Exe: os.Getenv("PI_REMOTE_NATIVE_EXE"), ConfigPath: f.configPath, Profile: f.profile, Password: testPassword})
	if err != nil {
		t.Fatal(err)
	}
	f.holderPID = pid
	cmd := exec.Command("node", entry, "--profile", profileName)
	cmd.Env = append(os.Environ(), "PI_REMOTE_CONFIG="+f.configPath)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	var stderr syncBuffer
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	reader := bufio.NewReader(stdout)
	type rpcMessage struct {
		ID     int `json:"id"`
		Result struct {
			Content []struct {
				Text string `json:"text"`
			} `json:"content"`
		} `json:"result"`
		Error *struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	call := func(id int, method string, params any) rpcMessage {
		t.Helper()
		request, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params})
		if _, err := fmt.Fprintln(stdin, string(request)); err != nil {
			t.Fatal(err)
		}
		line := make(chan struct {
			msg rpcMessage
			err error
		}, 1)
		go func() {
			text, err := reader.ReadBytes('\n')
			var message rpcMessage
			if err == nil {
				err = json.Unmarshal(text, &message)
			}
			line <- struct {
				msg rpcMessage
				err error
			}{message, err}
		}()
		select {
		case result := <-line:
			if result.err != nil {
				t.Fatalf("MCP %s response: %v stderr=%q", method, result.err, stderr.String())
			}
			return result.msg
		case <-time.After(4 * time.Second):
			t.Fatalf("MCP %s timed out; stderr=%q", method, stderr.String())
		}
		return rpcMessage{}
	}
	if got := call(1, "initialize", map[string]any{"protocolVersion": "2024-11-05"}); got.Error != nil || got.ID != 1 {
		t.Fatalf("initialize: %+v", got)
	}
	if _, err := fmt.Fprintln(stdin, `{"jsonrpc":"2.0","method":"notifications/initialized"}`); err != nil {
		t.Fatal(err)
	}
	listed := call(2, "tools/list", map[string]any{})
	if listed.Error != nil {
		t.Fatalf("tools/list: %+v", listed)
	}
	called := call(3, "tools/call", map[string]any{"name": "remote_exec", "arguments": map[string]any{"command": sshtest.CommandMarker}})
	if called.Error != nil || len(called.Result.Content) != 1 || !strings.Contains(called.Result.Content[0].Text, "marker") || !strings.Contains(called.Result.Content[0].Text, "status=ok exit=0") {
		t.Fatalf("tools/call: %+v stderr=%q", called, stderr.String())
	}
	_ = stdin.Close()
	waitDone := make(chan error, 1)
	go func() { waitDone <- cmd.Wait() }()
	select {
	case err := <-waitDone:
		if err != nil {
			t.Fatalf("MCP exit: %v stderr=%q", err, stderr.String())
		}
	case <-time.After(4 * time.Second):
		t.Fatal("MCP did not exit after stdio EOF")
	}
	if tcp, auth, _ := f.server.Counts(); tcp != 1 || auth != 1 {
		t.Fatalf("MCP/CLI reconnected: tcp=%d auth=%d", tcp, auth)
	}
}

// TestSessionLifecycle is the manual-acceptance rehearsal: start (detached),
// two exec calls that share one TCP connection and one authentication, a long
// command that a late watcher sees, a bounded stop while that command is still
// running, and a refused exec afterwards with no reconnect.
func TestSessionLifecycle(t *testing.T) {
	f := newFixture(t, defaultPersist)

	holderPID, err := launch.Start(launch.StartOptions{
		Exe:        f.exe,
		ConfigPath: f.configPath,
		Profile:    f.profile,
		Password:   testPassword,
	})
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	f.holderPID = holderPID
	if err := f.server.WaitAuth(1, 20*time.Second); err != nil {
		t.Fatalf("no authentication reached the fixture: %v", err)
	}
	if tcp, auth, pty := f.server.Counts(); tcp != 1 || auth != 1 || pty != 0 {
		t.Fatalf("after start: tcp=%d auth=%d pty=%d, want 1/1/0", tcp, auth, pty)
	}

	// The first watcher is a separate process, like the human's window two.
	firstWatch := f.startProc("watch", "--profile", profileName)
	defer killProc(firstWatch)
	waitForProc(t, firstWatch, 15*time.Second, "watching profile 'loop'")

	// Two exec calls from two separate client processes reuse the connection.
	for i := 1; i <= 2; i++ {
		code, stdout, stderr := f.run(30*time.Second, "exec", "--profile", profileName, "--", sshtest.CommandMarker)
		if code != 0 {
			t.Fatalf("exec %d exit=%d stdout=%q stderr=%q", i, code, stdout, stderr)
		}
	}
	if tcp, auth, _ := f.server.Counts(); tcp != 1 || auth != 1 {
		t.Fatalf("separate exec clients opened another connection: tcp=%d auth=%d", tcp, auth)
	}

	// A long command through a third separate process.
	slow := f.startProc("exec", "--profile", profileName, "--", sshtest.CommandSlow)
	defer killProc(slow)
	select {
	case <-f.server.SlowStarted():
	case <-time.After(30 * time.Second):
		t.Fatalf("the long command never started on the fixture (stderr=%q)", slow.stderr.String())
	}

	// A watcher that joins late must be told which command is running now.
	late := f.startProc("watch", "--profile", profileName)
	defer killProc(late)
	waitForProc(t, late, 15*time.Second, "active #3", sshtest.CommandSlow)

	// Still running: the long command has not finished on its own.
	select {
	case <-slow.done:
		t.Fatalf("the long command finished before stop (exit=%d)", slow.code)
	case <-time.After(750 * time.Millisecond):
	}

	waitForProc(t, slow, 3*time.Second, "partial stream\x00\xff")
	// Stop must be bounded and must work while the command is still active.
	stopStarted := time.Now()
	stopCode, stopOut, stopErr := f.run(30*time.Second, "stop", "--profile", profileName)
	stopElapsed := time.Since(stopStarted)
	if stopCode != 0 {
		t.Fatalf("stop exit=%d stdout=%q stderr=%q", stopCode, stopOut, stopErr)
	}
	if stopElapsed > 15*time.Second {
		t.Fatalf("stop took %s, which is not bounded before the 60s natural completion", stopElapsed)
	}
	if !strings.Contains(stopOut, "ssh disconnected before this was reported") {
		t.Fatalf("stop did not confirm the disconnect: %q", stopOut)
	}

	// The in-flight command reports an unknown remote status; it is never
	// claimed as killed and never retried.
	slowCode, finished := slow.wait(20 * time.Second)
	if !finished {
		t.Fatal("the long exec client did not end after stop")
	}
	if got := slow.stdout.String(); got != "partial stream\x00\xff" {
		t.Fatalf("interrupted stdout = %x", got)
	}
	if slowCode != 255 {
		t.Fatalf("exec during stop exit=%d, want 255 (unknown); stderr=%q", slowCode, slow.stderr.String())
	}
	if !strings.Contains(slow.stderr.String(), "unknown") {
		t.Fatalf("exec during stop did not explain the unknown status: %q", slow.stderr.String())
	}
	if strings.Contains(strings.ToLower(slow.stderr.String()), "killed") {
		t.Fatalf("exec claimed the remote process was killed: %q", slow.stderr.String())
	}

	// The fixture saw exactly the three commands, and the long one was cut off
	// by the closed transport rather than finishing naturally.
	execs := f.server.Execs()
	if len(execs) != 3 {
		t.Fatalf("fixture saw %d exec requests, want 3: %+v", len(execs), execs)
	}
	for i, want := range [][]string{
		{sshtest.CommandMarker},
		{sshtest.CommandMarker},
		{sshtest.CommandSlow},
	} {
		if execs[i].ParseErr != nil {
			t.Fatalf("exec %d was not a quoted argv: %v", i, execs[i].ParseErr)
		}
		if strings.Join(execs[i].Argv, "\x00") != strings.Join(want, "\x00") {
			t.Fatalf("exec %d argv=%q, want %q", i, execs[i].Argv, want)
		}
	}
	if !execs[2].Cancelled {
		t.Fatalf("the long command finished naturally instead of being cut off by the stop")
	}

	// Both watchers end cleanly and show the disconnect after the command.
	lateCode, lateDone := late.wait(20 * time.Second)
	if !lateDone || lateCode != 0 {
		t.Fatalf("late watcher exit=%d (finished=%v) stdout=%q stderr=%q", lateCode, lateDone, late.stdout.String(), late.stderr.String())
	}
	lateText := late.stdout.String()
	if !strings.Contains(lateText, "disconnected:") {
		t.Fatalf("late watcher never saw the disconnect: %q", lateText)
	}
	stoppingAt := strings.Index(lateText, "stopping:")
	finishedAt := strings.Index(lateText, "finished #3")
	disconnectedAt := strings.Index(lateText, "disconnected:")
	if stoppingAt < 0 || finishedAt < 0 || disconnectedAt < 0 || !(stoppingAt < finishedAt && finishedAt < disconnectedAt) {
		t.Fatalf("watcher order wrong (stopping=%d finished=%d disconnected=%d): %q", stoppingAt, finishedAt, disconnectedAt, lateText)
	}

	firstCode, firstDone := firstWatch.wait(20 * time.Second)
	if !firstDone || firstCode != 0 {
		t.Fatalf("first watcher exit=%d (finished=%v) stderr=%q", firstCode, firstDone, firstWatch.stderr.String())
	}
	firstText := firstWatch.stdout.String()
	if strings.Contains(firstText+lateText, "partial stream") {
		t.Fatal("remote output appeared in watch metadata")
	}
	for _, want := range []string{"started #1", "finished #1", "exit status 0", "started #3", "disconnected:"} {
		if !strings.Contains(firstText, want) {
			t.Fatalf("first watcher output missing %q: %q", want, firstText)
		}
	}

	// After stop: new work is refused locally, and nothing reconnects.
	refusedCode, refusedOut, refusedErr := f.run(30*time.Second, "exec", "--profile", profileName, "--", sshtest.CommandMarker)
	if refusedCode != 1 {
		t.Fatalf("exec after stop exit=%d stdout=%q stderr=%q, want 1", refusedCode, refusedOut, refusedErr)
	}
	if !strings.Contains(refusedErr, "was not started") {
		t.Fatalf("exec after stop did not state that nothing ran: %q", refusedErr)
	}
	waitFor(t, 15*time.Second, "the holder to exit", func() bool {
		code, _, stderr := f.run(30*time.Second, "exec", "--profile", profileName, "--", sshtest.CommandMarker)
		return code == 1 && strings.Contains(stderr, "no session")
	})
	for _, args := range [][]string{
		{"watch", "--profile", profileName},
		{"stop", "--profile", profileName},
	} {
		code, stdout, stderr := f.run(30*time.Second, args...)
		if code != 1 || !strings.Contains(stderr, "no session") {
			t.Fatalf("%v after stop exit=%d stdout=%q stderr=%q, want 1/no session", args, code, stdout, stderr)
		}
	}

	// The refused calls were refused locally: no extra TCP, no extra auth, no
	// extra remote exec, and the one transport is closed.
	time.Sleep(500 * time.Millisecond)
	if tcp, auth, pty := f.server.Counts(); tcp != 1 || auth != 1 || pty != 0 {
		t.Fatalf("after stop: tcp=%d auth=%d pty=%d, want 1/1/0 (no reconnect)", tcp, auth, pty)
	}
	if got := len(f.server.Execs()); got != 3 {
		t.Fatalf("refused exec attempts reached the remote: %d execs recorded", got)
	}
	waitFor(t, 10*time.Second, "the fixture to see the closed transport", func() bool {
		return f.server.ClosedConnections() == 1
	})
}

// TestLauncherDetachesHolder proves the holder survives the process that
// started it: a separate launcher process starts the session, prints the holder
// pid, and exits without stopping anything.
func TestLauncherDetachesHolder(t *testing.T) {
	f := newFixture(t, defaultPersist)

	launcher := exec.Command(os.Args[0], "-test.run=^TestHelperLauncherProcess$")
	launcher.Env = append(os.Environ(),
		"PI_REMOTE_HELPER=1",
		"PI_REMOTE_HELPER_EXE="+f.exe,
		"PI_REMOTE_HELPER_CONFIG="+f.configPath,
		"PI_REMOTE_HELPER_PROFILE="+profileName,
	)
	launcher.Stdin = strings.NewReader(testPassword + "\n")
	var stdout, stderr bytes.Buffer
	launcher.Stdout, launcher.Stderr = &stdout, &stderr
	if err := launcher.Start(); err != nil {
		t.Fatalf("start launcher helper: %v", err)
	}
	if err := launcher.Wait(); err != nil {
		t.Fatalf("launcher helper failed: %v stderr=%q", err, stderr.String())
	}
	pid := parseHolderPID(t, stdout.String())
	f.holderPID = pid

	// End a watcher without invoking its Ctrl+C handler, as when its window closes.
	watch := f.startProc("watch", "--profile", profileName)
	defer killProc(watch)
	waitForProc(t, watch, 15*time.Second, "watching profile 'loop'")
	killProc(watch)
	if _, done := watch.wait(5 * time.Second); !done {
		t.Fatal("watch did not exit")
	}

	// Both foreground processes are gone; the holder must still answer.
	code, out, errOut := f.run(30*time.Second, "exec", "--profile", profileName, "--", sshtest.CommandMarker)
	if code != 0 {
		t.Fatalf("exec after the launcher exited: exit=%d stdout=%q stderr=%q", code, out, errOut)
	}
	if tcp, auth, _ := f.server.Counts(); tcp != 1 || auth != 1 {
		t.Fatalf("detached holder reconnected: tcp=%d auth=%d", tcp, auth)
	}
	if code, out, errOut := f.run(30*time.Second, "stop", "--profile", profileName); code != 0 {
		t.Fatalf("stop of the detached holder: exit=%d stdout=%q stderr=%q", code, out, errOut)
	}
}

// TestHelperLauncherProcess is the helper half of TestLauncherDetachesHolder. It
// is only ever started by that test.
func TestHelperLauncherProcess(t *testing.T) {
	if os.Getenv("PI_REMOTE_HELPER") != "1" {
		t.Skip("helper process only")
	}
	password, err := readLine(os.Stdin)
	if err != nil || password == "" {
		fmt.Fprintf(os.Stderr, "helper: no password on stdin: %v\n", err)
		os.Exit(2)
	}
	cfg, err := config.Load(os.Getenv("PI_REMOTE_HELPER_CONFIG"))
	if err != nil {
		fmt.Fprintf(os.Stderr, "helper: %v\n", err)
		os.Exit(2)
	}
	profile, err := cfg.Resolve(os.Getenv("PI_REMOTE_HELPER_PROFILE"), true)
	if err != nil {
		fmt.Fprintf(os.Stderr, "helper: %v\n", err)
		os.Exit(2)
	}
	pid, err := launch.Start(launch.StartOptions{
		Exe:        os.Getenv("PI_REMOTE_HELPER_EXE"),
		ConfigPath: os.Getenv("PI_REMOTE_HELPER_CONFIG"),
		Profile:    profile,
		Password:   password,
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "helper: %v\n", err)
		os.Exit(1)
	}
	fmt.Printf("HOLDER-PID %d\n", pid)
	// Exit without stopping: the detached holder must keep running.
	os.Exit(0)
}

// TestStartRequiresConsole checks the no-TTY path: a piped password is refused
// before any TCP connection is attempted.
func TestStartRequiresConsole(t *testing.T) {
	f := newFixture(t, defaultPersist)

	cmd := exec.Command(f.exe, "start", "--profile", profileName)
	cmd.Env = append(os.Environ(), "PI_REMOTE_CONFIG="+f.configPath)
	cmd.Stdin = strings.NewReader(testPassword + "\n")
	output, err := cmd.CombinedOutput()
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) {
		t.Fatalf("start without a console returned %v, want a non-zero exit: %s", err, output)
	}
	if code := exitErr.ExitCode(); code != 1 {
		t.Fatalf("start without a console exit=%d, want 1: %s", code, output)
	}
	if !strings.Contains(string(output), "interactive console") {
		t.Fatalf("start without a console did not explain the TTY requirement: %q", output)
	}
	if tcp, auth, _ := f.server.Counts(); tcp != 0 || auth != 0 {
		t.Fatalf("start without a console still reached the network: tcp=%d auth=%d", tcp, auth)
	}
}

// TestUnknownHostKeyRefused checks that a known_hosts mismatch aborts before the
// password is sent.
func TestUnknownHostKeyRefused(t *testing.T) {
	_, otherPrivate, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate other host key: %v", err)
	}
	otherSigner, err := ssh.NewSignerFromKey(otherPrivate)
	if err != nil {
		t.Fatalf("other signer: %v", err)
	}
	f := newFixtureWithKnownHosts(t, defaultPersist, func(server *sshtest.Server) string {
		return sshtest.KnownHostsLine("127.0.0.1", server.Port(), otherSigner.PublicKey())
	})

	pid, err := launch.Start(launch.StartOptions{
		Exe:        f.exe,
		ConfigPath: f.configPath,
		Profile:    f.profile,
		Password:   testPassword,
	})
	if err == nil {
		f.holderPID = pid
		t.Fatal("start accepted a host key that is not in known_hosts")
	}
	if !strings.Contains(strings.ToLower(err.Error()), "knownhosts") {
		t.Fatalf("start error does not name host key verification: %v", err)
	}
	if tcp, auth, _ := f.server.Counts(); tcp != 1 || auth != 0 {
		t.Fatalf("host key rejection: tcp=%d auth=%d, want 1/0 (password must not be sent)", tcp, auth)
	}
	// The failed holder must not leave a session behind.
	code, stdout, stderr := f.run(30*time.Second, "exec", "--profile", profileName, "--", sshtest.CommandMarker)
	if code != 1 || !strings.Contains(stderr, "no session") {
		t.Fatalf("exec after a refused start: exit=%d stdout=%q stderr=%q", code, stdout, stderr)
	}
}

// TestExecStdinRoundTrip is the release gate for routing Pi file writes to native.
func TestExecStdinRoundTrip(t *testing.T) {
	f := newFixture(t, defaultPersist)
	pid, err := launch.Start(launch.StartOptions{Exe: f.exe, ConfigPath: f.configPath, Profile: f.profile, Password: testPassword})
	if err != nil {
		t.Fatal(err)
	}
	f.holderPID = pid

	payload := []byte{'p', 0, 0xff, '\r', '\n', 'r', 0x80}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	store := exec.CommandContext(ctx, f.exe, "exec", "--profile", profileName, "--", sshtest.CommandStore)
	store.Env = append(os.Environ(), "PI_REMOTE_CONFIG="+f.configPath)
	store.Stdin = bytes.NewReader(payload)
	if output, err := store.CombinedOutput(); err != nil {
		t.Fatalf("store: %v (%q)", err, output)
	}
	if got := f.server.StoredFile(); !bytes.Equal(got, payload) {
		t.Errorf("store exited 0 but fixture received %x; want %x", got, payload)
	}
	code, stdout, stderr := f.run(10*time.Second, "exec", "--profile", profileName, "--", sshtest.CommandLoad)
	if code != 0 || !bytes.Equal([]byte(stdout), payload) {
		t.Errorf("load exit=%d stdout=%x stderr=%q; want exit=0 stdout=%x", code, stdout, stderr, payload)
	}

	// Empty input is an explicit EOF frame, not a missing stream request.
	store = exec.CommandContext(ctx, f.exe, "exec", "--profile", profileName, "--", sshtest.CommandStore)
	store.Env = append(os.Environ(), "PI_REMOTE_CONFIG="+f.configPath)
	store.Stdin = bytes.NewReader(nil)
	if output, err := store.CombinedOutput(); err != nil {
		t.Fatalf("store empty input: %v (%q)", err, output)
	}
	if got := f.server.StoredFile(); len(got) != 0 {
		t.Fatalf("empty store received %d bytes, want zero", len(got))
	}

	// Exceed the SSH channel window so serial stdin/output copying would stall.
	wantStdout, wantStderr := make([]byte, 3<<20), make([]byte, 3<<20)
	for i := range wantStdout {
		wantStdout[i] = byte(i*31 + 7)
		wantStderr[i] = ^wantStdout[i]
	}
	cmd := exec.CommandContext(ctx, f.exe, "exec", "--profile", profileName, "--", sshtest.CommandStreams)
	cmd.Env = append(os.Environ(), "PI_REMOTE_CONFIG="+f.configPath)
	var stdoutBuf, stderrBuf bytes.Buffer
	cmd.Stdin, cmd.Stdout, cmd.Stderr = bytes.NewReader(wantStdout), &stdoutBuf, &stderrBuf
	var exitErr *exec.ExitError
	if err := cmd.Run(); !errors.As(err, &exitErr) || exitErr.ExitCode() != 7 {
		t.Fatalf("mixed output: %v (stdout %d bytes, stderr %d bytes)", err, stdoutBuf.Len(), stderrBuf.Len())
	}
	if !bytes.Equal(stdoutBuf.Bytes(), wantStdout) || !bytes.Equal(stderrBuf.Bytes(), wantStderr) {
		t.Fatalf("mixed output mismatch: stdout=%d/%d stderr=%d/%d", stdoutBuf.Len(), len(wantStdout), stderrBuf.Len(), len(wantStderr))
	}

	// A command which doesn't read stdin must finish with the input pipe open.
	marker := exec.CommandContext(ctx, f.exe, "exec", "--profile", profileName, "--", sshtest.CommandMarker)
	marker.Env = cmd.Env
	openInput, err := marker.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer openInput.Close()
	if out, err := marker.CombinedOutput(); err != nil || string(out) != "marker\n" {
		t.Fatalf("open stdin: output=%q err=%v", out, err)
	}
}

func TestExecReported255KeepsStreams(t *testing.T) {
	f := newFixture(t, defaultPersist)
	pid, err := launch.Start(launch.StartOptions{Exe: f.exe, ConfigPath: f.configPath, Profile: f.profile, Password: testPassword})
	if err != nil {
		t.Fatal(err)
	}
	f.holderPID = pid
	cmd := exec.Command(f.exe, "exec", "--profile", profileName, "--", "probe-exit-255")
	cmd.Env = append(os.Environ(), "PI_REMOTE_CONFIG="+f.configPath)
	var out, errOut bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errOut
	err = cmd.Run()
	var exitErr *exec.ExitError
	if !errors.As(err, &exitErr) || exitErr.ExitCode() != 255 {
		t.Fatalf("exit=%v stdout=%x stderr=%x", err, out.Bytes(), errOut.Bytes())
	}
	if !bytes.Equal(out.Bytes(), []byte{0, 0xff}) || !bytes.Equal(errOut.Bytes(), []byte{0xfe, 0}) {
		t.Fatalf("streams stdout=%x stderr=%x", out.Bytes(), errOut.Bytes())
	}
}

func TestExecClientGoneAfterEOF(t *testing.T) {
	f := newFixture(t, defaultPersist)
	pid, err := launch.Start(launch.StartOptions{Exe: f.exe, ConfigPath: f.configPath, Profile: f.profile, Password: testPassword})
	if err != nil {
		t.Fatal(err)
	}
	f.holderPID = pid
	watch := f.startProc("watch", "--profile", profileName)
	defer killProc(watch)
	waitForProc(t, watch, 3*time.Second, "watching profile")
	client := f.startProc("exec", "--profile", profileName, "--", sshtest.CommandWaitAfterEOF)
	defer killProc(client)
	waitForProc(t, client, 3*time.Second, "received EOF")
	killProc(client)
	waitForProc(t, watch, 3*time.Second, "finished #1", "unknown")
	if code, out, errOut := f.run(3*time.Second, "exec", "--profile", profileName, "--", sshtest.CommandMarker); code != 0 || out != "marker\n" {
		t.Fatalf("subsequent exec: %d %q %q", code, out, errOut)
	}
	if tcp, auth, _ := f.server.Counts(); tcp != 1 || auth != 1 {
		t.Fatalf("unexpected reconnect: tcp=%d auth=%d", tcp, auth)
	}
}

func TestExecClientGoneDuringUpload(t *testing.T) {
	f := newFixture(t, defaultPersist)
	pid, err := launch.Start(launch.StartOptions{Exe: f.exe, ConfigPath: f.configPath, Profile: f.profile, Password: testPassword})
	if err != nil {
		t.Fatal(err)
	}
	f.holderPID = pid
	watch := f.startProc("watch", "--profile", profileName)
	defer killProc(watch)
	waitForProc(t, watch, 3*time.Second, "watching profile")
	cmd := exec.Command(f.exe, "exec", "--profile", profileName, "--", sshtest.CommandSlow)
	cmd.Env = append(os.Environ(), "PI_REMOTE_CONFIG="+f.configPath)
	input, err := cmd.StdinPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer input.Close()
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	defer func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }()
	// Let the client upload beyond one SSH window to a command which never reads.
	result := make(chan error, 1)
	go func() { _, err := input.Write(make([]byte, 8<<20)); result <- err }()
	select {
	case <-f.server.SlowStarted():
	case <-time.After(3 * time.Second):
		t.Fatal("fixture did not start")
	}
	select {
	case err := <-result:
		t.Fatalf("expected backpressure, write returned %v", err)
	case <-time.After(300 * time.Millisecond):
	}
	if err := cmd.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	waitForProc(t, watch, 3*time.Second, "finished #1", "unknown")
	if code, out, errOut := f.run(3*time.Second, "exec", "--profile", profileName, "--", sshtest.CommandMarker); code != 0 || out != "marker\n" {
		t.Fatalf("subsequent exec: %d %q %q", code, out, errOut)
	}
}

func TestStopWithAllClientSlotsOccupied(t *testing.T) {
	f := newFixture(t, defaultPersist)
	pid, err := launch.Start(launch.StartOptions{Exe: f.exe, ConfigPath: f.configPath, Profile: f.profile, Password: testPassword})
	if err != nil {
		t.Fatal(err)
	}
	f.holderPID = pid
	slow := f.startProc("exec", "--profile", profileName, "--", sshtest.CommandSlow)
	defer killProc(slow)
	waitForProc(t, slow, 5*time.Second, "partial stream")
	for i := 1; i < 8; i++ {
		watch := f.startProc("watch", "--profile", profileName)
		defer killProc(watch)
		waitForProc(t, watch, 5*time.Second, "active #1")
	}
	code, _, errOut := f.run(3*time.Second, "exec", "--profile", profileName, "--", sshtest.CommandMarker)
	if code != 1 || !strings.Contains(errOut, "busy") {
		t.Fatalf("expected all ordinary slots busy: exit=%d stderr=%q", code, errOut)
	}
	code, out, errOut := f.run(5*time.Second, "stop", "--profile", profileName)
	if code != 0 || !strings.Contains(out, "disconnected") {
		t.Fatalf("stop at capacity: exit=%d stdout=%q stderr=%q", code, out, errOut)
	}
	waitFor(t, 3*time.Second, "sole SSH connection to close", func() bool { return f.server.ClosedConnections() == 1 })
	if code, done := slow.wait(3 * time.Second); !done || code != 255 {
		t.Fatalf("in-flight exec: done=%v code=%d", done, code)
	}
	if n := len(f.server.Execs()); n != 1 {
		t.Fatalf("fixture saw %d execs, want only the slow command", n)
	}
}

type fixture struct {
	t          *testing.T
	exe        string
	configPath string
	profile    config.Profile
	server     *sshtest.Server
	holderPID  int
}

func newFixture(t *testing.T, persist string) *fixture {
	t.Helper()
	return newFixtureWithKnownHosts(t, persist, func(server *sshtest.Server) string {
		return server.KnownHostsLine()
	})
}

func newFixtureWithKnownHosts(t *testing.T, persist string, knownHostsLine func(*sshtest.Server) string) *fixture {
	t.Helper()
	server, err := sshtest.Start(sshtest.Options{User: testUser, Password: testPassword})
	if err != nil {
		t.Fatalf("start fixture server: %v", err)
	}
	dir := t.TempDir()
	knownHostsPath := filepath.Join(dir, "known_hosts")
	if err := os.WriteFile(knownHostsPath, []byte(knownHostsLine(server)+"\n"), 0o600); err != nil {
		_ = server.Close()
		t.Fatalf("write known_hosts: %v", err)
	}
	configPath := filepath.Join(dir, "config.toml")
	body := fmt.Sprintf(`default_profile = "%s"

[profiles.%s]
backend = "native"
user = "%s"
host = "127.0.0.1"
port = %d
known_hosts = '%s'
persist = "%s"
`, profileName, profileName, testUser, server.Port(), knownHostsPath, persist)
	if err := os.WriteFile(configPath, []byte(body), 0o600); err != nil {
		_ = server.Close()
		t.Fatalf("write config: %v", err)
	}
	cfg, err := config.Load(configPath)
	if err != nil {
		_ = server.Close()
		t.Fatalf("load config: %v", err)
	}
	profile, err := cfg.Resolve("", true)
	if err != nil {
		_ = server.Close()
		t.Fatalf("resolve profile: %v", err)
	}
	f := &fixture{
		t:          t,
		exe:        testBinary(t),
		configPath: configPath,
		profile:    profile,
		server:     server,
	}
	t.Cleanup(f.cleanup)
	return f
}

func (f *fixture) cleanup() {
	if code, _, _ := f.run(20*time.Second, "stop", "--profile", profileName); code != 0 {
		if f.holderPID != 0 && f.server.ClosedConnections() == 0 {
			if proc, err := os.FindProcess(f.holderPID); err == nil {
				_ = proc.Kill()
			}
		}
	}
	_ = f.server.Close()
}

// run executes one client command and waits for it.
func (f *fixture) run(timeout time.Duration, args ...string) (int, string, string) {
	f.t.Helper()
	p := f.startProc(args...)
	code, finished := p.wait(timeout)
	if !finished {
		killProc(p)
		f.t.Fatalf("%v did not finish within %s (stdout=%q stderr=%q)", args, timeout, p.stdout.String(), p.stderr.String())
	}
	return code, p.stdout.String(), p.stderr.String()
}

func (f *fixture) startProc(args ...string) *proc {
	f.t.Helper()
	cmd := exec.Command(f.exe, args...)
	cmd.Env = append(os.Environ(), "PI_REMOTE_CONFIG="+f.configPath)
	stdout, stderr := &syncBuffer{}, &syncBuffer{}
	cmd.Stdout, cmd.Stderr = stdout, stderr
	if err := cmd.Start(); err != nil {
		f.t.Fatalf("start %v: %v", args, err)
	}
	p := &proc{cmd: cmd, stdout: stdout, stderr: stderr, done: make(chan struct{})}
	go func() {
		err := cmd.Wait()
		code := 0
		if err != nil {
			var exitErr *exec.ExitError
			if errors.As(err, &exitErr) {
				code = exitErr.ExitCode()
			} else {
				code = -1
			}
		}
		p.code = code
		close(p.done)
	}()
	return p
}

type proc struct {
	cmd            *exec.Cmd
	stdout, stderr *syncBuffer
	done           chan struct{}
	code           int
}

func (p *proc) wait(timeout time.Duration) (int, bool) {
	select {
	case <-p.done:
		return p.code, true
	case <-time.After(timeout):
		return 0, false
	}
}

func killProc(p *proc) {
	select {
	case <-p.done:
		return
	default:
		if p.cmd.Process != nil {
			_ = p.cmd.Process.Kill()
		}
	}
}

type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func waitFor(t *testing.T, timeout time.Duration, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out after %s waiting for %s", timeout, what)
}

// waitForProc waits until a client process printed every wanted fragment. On
// failure it reports what the process actually printed.
func waitForProc(t *testing.T, p *proc, timeout time.Duration, wants ...string) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		text := p.stdout.String()
		matched := true
		for _, want := range wants {
			if !strings.Contains(text, want) {
				matched = false
				break
			}
		}
		if matched {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("client did not report %q within %s; stdout=%q stderr=%q", wants, timeout, p.stdout.String(), p.stderr.String())
}

func parseHolderPID(t *testing.T, output string) int {
	t.Helper()
	for _, line := range strings.Split(output, "\n") {
		if rest, ok := strings.CutPrefix(strings.TrimSpace(line), "HOLDER-PID "); ok {
			var pid int
			if _, err := fmt.Sscanf(rest, "%d", &pid); err != nil || pid <= 0 {
				t.Fatalf("helper printed an unusable holder pid: %q", line)
			}
			return pid
		}
	}
	t.Fatalf("helper did not report the holder pid: %q", output)
	return 0
}

func readLine(r *os.File) (string, error) {
	var line []byte
	one := make([]byte, 1)
	for {
		n, err := r.Read(one)
		if n == 1 {
			if one[0] == '\n' {
				return strings.TrimRight(string(line), "\r"), nil
			}
			line = append(line, one[0])
		}
		if err != nil {
			return "", err
		}
	}
}

// testBinary builds the real Windows amd64 executable and returns its path. The
// whole test suite shares one build.
func testBinary(t *testing.T) string {
	t.Helper()
	if override := os.Getenv("PI_REMOTE_NATIVE_EXE"); override != "" {
		return override
	}
	buildOnce.Do(func() {
		root, err := moduleRoot()
		if err != nil {
			buildErr = err
			return
		}
		dir, err := os.MkdirTemp("", "pi-remote-native-exe-")
		if err != nil {
			buildErr = err
			return
		}
		buildPath = filepath.Join(dir, "pi-remote.exe")
		build := exec.Command("go", "build", "-o", buildPath, "./cmd/pi-remote")
		build.Dir = root
		build.Env = append(os.Environ(), "CGO_ENABLED=0")
		if output, err := build.CombinedOutput(); err != nil {
			buildErr = fmt.Errorf("go build: %v: %s", err, output)
		}
	})
	if buildErr != nil {
		t.Fatalf("build pi-remote: %v", buildErr)
	}
	return buildPath
}

func moduleRoot() (string, error) {
	dir, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return dir, nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", errors.New("no go.mod found above the test directory")
		}
		dir = parent
	}
}
