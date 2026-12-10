//go:build windows

// Package sshtest is a synthetic SSH server for the offline integration tests.
// It listens on the real Win32 loopback interface, counts TCP connections and
// authentications, and only understands a fixed set of benign commands. It is
// never used by the pi-remote binary.
package sshtest

import (
	"crypto/ed25519"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"net"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

// Fixed commands the fixture understands. Anything else exits 127.
const (
	// CommandMarker prints one line and exits 0.
	CommandMarker = "probe-marker"
	// CommandExit7 exits with status 7.
	CommandExit7 = "probe-exit-7"
	// CommandEcho prints its single argument, for argv boundary checks.
	CommandEcho = "probe-echo"
	// These two probes share one in-memory file per fixture server.
	CommandStore   = "probe-store"
	CommandLoad    = "probe-load"
	CommandStreams = "probe-streams"
	// CommandSlow keeps running until the connection closes (natural end after
	// SlowDuration), so a test can stop it before it finishes on its own.
	CommandSlow         = "probe-slow"
	CommandWaitAfterEOF = "probe-wait-after-eof"
)

// SlowDuration is the natural run time of CommandSlow.
const SlowDuration = 60 * time.Second

// Exec is one recorded exec request.
type Exec struct {
	Raw       string
	Argv      []string
	ParseErr  error
	Started   time.Time
	Finished  time.Time
	Cancelled bool
}

// Options configures the fixture.
type Options struct {
	User     string
	Password string
	// HostKey is optional; a fresh ed25519 key is generated when nil.
	HostKey ssh.Signer
}

// Server is a running fixture.
type Server struct {
	hostKey  ssh.Signer
	user     string
	password string
	listener net.Listener

	mu       sync.Mutex
	tcp      int
	auth     int
	pty      int
	closed   int
	execs    []*Exec
	file     []byte
	slowSeen bool
	slowOnce sync.Once
	slowCh   chan struct{}
	done     chan struct{}
	wg       sync.WaitGroup
}

// Start listens on 127.0.0.1 and serves until Close.
func Start(opts Options) (*Server, error) {
	hostKey := opts.HostKey
	if hostKey == nil {
		_, private, err := ed25519.GenerateKey(rand.Reader)
		if err != nil {
			return nil, err
		}
		hostKey, err = ssh.NewSignerFromKey(private)
		if err != nil {
			return nil, err
		}
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}

	s := &Server{
		hostKey:  hostKey,
		user:     opts.User,
		password: opts.Password,
		listener: listener,
		slowCh:   make(chan struct{}),
		done:     make(chan struct{}),
	}

	serverConfig := &ssh.ServerConfig{
		PasswordCallback: func(meta ssh.ConnMetadata, password []byte) (*ssh.Permissions, error) {
			if meta.User() != s.user || string(password) != s.password {
				return nil, fmt.Errorf("fixture credentials only")
			}
			s.mu.Lock()
			s.auth++
			s.mu.Unlock()
			return nil, nil
		},
	}
	serverConfig.AddHostKey(hostKey)

	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		s.acceptLoop(serverConfig)
	}()
	return s, nil
}

// Close stops the fixture and waits for its goroutines.
func (s *Server) Close() error {
	select {
	case <-s.done:
		return nil
	default:
		close(s.done)
	}
	err := s.listener.Close()
	finished := make(chan struct{})
	go func() {
		s.wg.Wait()
		close(finished)
	}()
	select {
	case <-finished:
	case <-time.After(5 * time.Second):
	}
	return err
}

// Port is the loopback port the fixture listens on.
func (s *Server) Port() int {
	return s.listener.Addr().(*net.TCPAddr).Port
}

// HostKey is the key the fixture presents.
func (s *Server) HostKey() ssh.PublicKey {
	return s.hostKey.PublicKey()
}

// KnownHostsLine is a known_hosts entry for 127.0.0.1 and Port.
func (s *Server) KnownHostsLine() string {
	return KnownHostsLine("127.0.0.1", s.Port(), s.hostKey.PublicKey())
}

// KnownHostsLine formats one known_hosts entry, matching ssh's bracket form for
// a non-standard port.
func KnownHostsLine(host string, port int, key ssh.PublicKey) string {
	return fmt.Sprintf("[%s]:%d %s", host, port, strings.TrimSpace(string(ssh.MarshalAuthorizedKey(key))))
}

// StoredFile returns a snapshot of the fixture file for transport assertions.
func (s *Server) StoredFile() []byte {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]byte(nil), s.file...)
}

// Counts reports accepted TCP connections, successful authentications and pty
// requests seen so far.
func (s *Server) Counts() (tcp, auth, pty int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.tcp, s.auth, s.pty
}

// ClosedConnections is how many SSH transports have ended.
func (s *Server) ClosedConnections() int {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closed
}

// Execs returns a copy of the recorded exec requests.
func (s *Server) Execs() []Exec {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Exec, 0, len(s.execs))
	for _, exec := range s.execs {
		out = append(out, *exec)
	}
	return out
}

// SlowStarted is closed when CommandSlow starts running.
func (s *Server) SlowStarted() <-chan struct{} {
	return s.slowCh
}

// WaitAuth waits until n authentications were recorded.
func (s *Server) WaitAuth(n int, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if _, auth, _ := s.Counts(); auth >= n {
			return nil
		}
		time.Sleep(20 * time.Millisecond)
	}
	return errors.New("no authentication arrived in time")
}

func (s *Server) acceptLoop(config *ssh.ServerConfig) {
	for {
		conn, err := s.listener.Accept()
		if err != nil {
			return
		}
		s.mu.Lock()
		s.tcp++
		s.mu.Unlock()
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			s.serve(conn, config)
		}()
	}
}

func (s *Server) serve(conn net.Conn, config *ssh.ServerConfig) {
	defer func() {
		_ = conn.Close()
		s.mu.Lock()
		s.closed++
		s.mu.Unlock()
	}()
	sshConn, channels, requests, err := ssh.NewServerConn(conn, config)
	if err != nil {
		// Host key rejection and failed authentication both land here.
		return
	}
	defer sshConn.Close()
	// The transport is the only reliable "client went away" signal here: the
	// caller can close stdin while the command is still running.
	transportClosed := make(chan struct{})
	defer close(transportClosed)
	go ssh.DiscardRequests(requests)
	for newChannel := range channels {
		if newChannel.ChannelType() != "session" {
			_ = newChannel.Reject(ssh.UnknownChannelType, "session only")
			continue
		}
		channel, reqs, err := newChannel.Accept()
		if err != nil {
			continue
		}
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			defer channel.Close()
			s.serveSession(channel, reqs, transportClosed)
		}()
	}
}

func (s *Server) serveSession(channel ssh.Channel, requests <-chan *ssh.Request, transportClosed <-chan struct{}) {
	for req := range requests {
		if req.Type != "exec" {
			if req.Type == "pty-req" {
				s.mu.Lock()
				s.pty++
				s.mu.Unlock()
			}
			_ = req.Reply(false, nil)
			continue
		}
		var payload struct{ Command string }
		if err := ssh.Unmarshal(req.Payload, &payload); err != nil {
			_ = req.Reply(false, nil)
			return
		}
		_ = req.Reply(true, nil)
		s.run(channel, payload.Command, transportClosed)
		return
	}
}

func (s *Server) run(channel ssh.Channel, raw string, transportClosed <-chan struct{}) {
	exec := &Exec{Raw: raw, Started: time.Now()}
	exec.Argv, exec.ParseErr = SplitQuoted(raw)
	s.mu.Lock()
	s.execs = append(s.execs, exec)
	s.mu.Unlock()

	switch {
	case exec.ParseErr != nil:
		sendExitStatus(channel, 1)
	case len(exec.Argv) == 1 && exec.Argv[0] == CommandMarker,
		len(exec.Argv) == 3 && exec.Argv[0] == "sh" && exec.Argv[1] == "-c" && exec.Argv[2] == CommandMarker:
		_, _ = io.WriteString(channel, "marker\n")
		sendExitStatus(channel, 0)
	case len(exec.Argv) == 1 && exec.Argv[0] == CommandStore:
		const limit = 64 << 10
		data, err := io.ReadAll(io.LimitReader(channel, limit+1))
		if err != nil || len(data) > limit {
			sendExitStatus(channel, 1)
			break
		}
		s.mu.Lock()
		s.file = data
		s.mu.Unlock()
		sendExitStatus(channel, 0)
	case len(exec.Argv) == 1 && exec.Argv[0] == CommandStreams:
		buf := make([]byte, 32<<10)
		for {
			n, err := channel.Read(buf)
			if n > 0 {
				_, _ = channel.Write(buf[:n])
				for i := range buf[:n] {
					buf[i] = ^buf[i]
				}
				_, _ = channel.Stderr().Write(buf[:n])
			}
			if err != nil {
				break
			}
		}
		sendExitStatus(channel, 7)
	case len(exec.Argv) == 1 && exec.Argv[0] == CommandLoad:
		s.mu.Lock()
		data := s.file
		s.mu.Unlock()
		if _, err := channel.Write(data); err != nil {
			sendExitStatus(channel, 1)
			break
		}
		sendExitStatus(channel, 0)
	case len(exec.Argv) == 1 && exec.Argv[0] == "probe-exit-255":
		_, _ = channel.Write([]byte{0, 0xff})
		_, _ = channel.Stderr().Write([]byte{0xfe, 0})
		sendExitStatus(channel, 255)
	case len(exec.Argv) == 1 && exec.Argv[0] == CommandExit7:
		sendExitStatus(channel, 7)
	case len(exec.Argv) == 2 && exec.Argv[0] == CommandEcho:
		_, _ = io.WriteString(channel, exec.Argv[1]+"\n")
		sendExitStatus(channel, 0)
	case len(exec.Argv) == 1 && exec.Argv[0] == CommandWaitAfterEOF:
		_, _ = io.Copy(io.Discard, channel)
		_, _ = io.WriteString(channel, "received EOF\n")
		<-transportClosed
	case len(exec.Argv) == 1 && exec.Argv[0] == CommandSlow:
		_, _ = io.WriteString(channel, "partial stream\x00\xff")
		s.slowOnce.Do(func() { close(s.slowCh) })
		// Keep running until the client's transport dies (the natural end is
		// SlowDuration). A stdin EOF alone does not end this command.
		select {
		case <-transportClosed:
			s.finishExec(exec, true)
			return
		case <-time.After(SlowDuration):
			sendExitStatus(channel, 0)
		}
	default:
		_, _ = io.WriteString(channel.Stderr(), "fixture: unknown command\n")
		sendExitStatus(channel, 127)
	}
	s.finishExec(exec, false)
}

func (s *Server) finishExec(exec *Exec, cancelled bool) {
	s.mu.Lock()
	exec.Finished = time.Now()
	exec.Cancelled = cancelled
	s.mu.Unlock()
}

func sendExitStatus(channel ssh.Channel, code uint32) {
	_, _ = channel.SendRequest("exit-status", false, ssh.Marshal(struct{ Code uint32 }{code}))
}

// SplitQuoted parses the single-quoted command string produced by
// session.JoinQuoted. Anything outside quotes is rejected, so the fixture fails
// loudly if the client ever stops quoting per argument.
func SplitQuoted(command string) ([]string, error) {
	var args []string
	var word strings.Builder
	inWord := false
	for i := 0; i < len(command); i++ {
		switch command[i] {
		case '\'':
			inWord = true
			i++
			for i < len(command) && command[i] != '\'' {
				word.WriteByte(command[i])
				i++
			}
			if i >= len(command) {
				return nil, fmt.Errorf("unterminated quote in %q", command)
			}
		case '\\':
			i++
			if i >= len(command) {
				return nil, fmt.Errorf("trailing backslash in %q", command)
			}
			word.WriteByte(command[i])
			inWord = true
		case ' ':
			if inWord {
				args = append(args, word.String())
				word.Reset()
				inWord = false
			}
		default:
			return nil, fmt.Errorf("unquoted character %q in %q", command[i], command)
		}
	}
	if inWord {
		args = append(args, word.String())
	}
	if len(args) == 0 {
		return nil, fmt.Errorf("empty command %q", command)
	}
	return args, nil
}
