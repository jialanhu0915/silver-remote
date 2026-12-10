//go:build windows

// Package session is the detached holder: one authenticated SSH connection,
// reused by every exec until the session is stopped or its idle timeout
// expires. It never retries and never reconnects.
package session

import (
	"errors"
	"fmt"
	"net"
	"os"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"

	"github.com/silver-pi-plugin/silver-remote/native/internal/config"
	"github.com/silver-pi-plugin/silver-remote/native/internal/ipc"
)

// MaxClients bounds concurrent control-channel clients (exec, watch, stop).
const MaxClients = 8

// Options configures one holder run.
type Options struct {
	Profile config.Profile
	// Password is the secret read on the console by `start`. It is kept in
	// memory only: not in argv, not in the environment, not in a file, and not
	// on the control channel.
	Password string
	// Ready is called after the SSH connection is authenticated and the
	// protected control channel exists. A failure here aborts the session.
	Ready func() error
}

// Run opens the connection, announces readiness and serves requests until the
// session is stopped.
func Run(opts Options) error {
	if opts.Profile.KnownHosts == "" {
		return fmt.Errorf("profile '%s' has no known_hosts file; the native prototype refuses unverified hosts", opts.Profile.Name)
	}

	hostKey, err := knownhosts.New(opts.Profile.KnownHosts)
	if err != nil {
		return fmt.Errorf("read known_hosts %s: %w", opts.Profile.KnownHosts, err)
	}
	idle, idleDisabled, err := config.ParseIdle(opts.Profile.Persist)
	if err != nil {
		return fmt.Errorf("profile '%s': %w", opts.Profile.Name, err)
	}

	clientConfig := &ssh.ClientConfig{
		User: opts.Profile.User,
		// Password authentication only, and only because a human typed the
		// password on a console. The host key is verified during key exchange,
		// before this method can send anything.
		Auth:            []ssh.AuthMethod{ssh.Password(opts.Password)},
		HostKeyCallback: hostKey,
		Timeout:         20 * time.Second,
		ClientVersion:   "SSH-2.0-silver-remote-native",
	}
	address := net.JoinHostPort(opts.Profile.Host, strconv.Itoa(opts.Profile.Port))
	client, err := ssh.Dial("tcp", address, clientConfig)
	if err != nil {
		return fmt.Errorf("connect to %s: %w", address, err)
	}

	h := &holder{
		profile:      opts.Profile,
		sessionID:    ipc.SessionID(opts.Profile.User, opts.Profile.Host, opts.Profile.Port),
		client:       client,
		startedAt:    time.Now().UTC(),
		idle:         idle,
		idleDisabled: idleDisabled,
		active:       map[uint64]ipc.Command{},
		subs:         map[*subscriber]struct{}{},
		closed:       make(chan struct{}),
		repliesDone:  make(chan struct{}),
	}

	server, err := ipc.Listen(ipc.PipeName(opts.Profile.User, opts.Profile.Host, opts.Profile.Port), MaxClients, h.serveConn)
	if err != nil {
		_ = client.Close()
		return err
	}

	stopServer, err := ipc.Listen(ipc.StopPipeName(opts.Profile.User, opts.Profile.Host, opts.Profile.Port), 1, h.serveStopConn)
	if err != nil {
		_ = client.Close()
		_ = server.Close()
		return err
	}
	defer stopServer.Close()

	// Both protected listeners are ready before the launcher receives READY.
	if opts.Ready != nil {
		if err := opts.Ready(); err != nil {
			_ = client.Close()
			_ = server.Close()
			return err
		}
	}

	h.mu.Lock()
	h.resetIdleLocked()
	h.mu.Unlock()

	go h.watchTransport()

	<-h.closed
	// Give admitted requests (including the stop caller itself) time to write
	// their final frames. Close then cancels I/O for stalled peers.
	select {
	case <-h.repliesDone:
	case <-time.After(2 * time.Second):
	}
	return server.Close()
}

type sessionState int

const (
	stateRunning sessionState = iota
	stateStopping
	stateStopped
)

type subscriber struct {
	events  chan ipc.Event
	done    chan struct{}
	dropped atomic.Int64
}

type holder struct {
	profile      config.Profile
	sessionID    string
	client       *ssh.Client
	startedAt    time.Time
	idle         time.Duration
	idleDisabled bool

	mu          sync.Mutex
	state       sessionState
	seq         uint64
	nextID      uint64
	active      map[uint64]ipc.Command
	subs        map[*subscriber]struct{}
	responders  int
	repliesDone chan struct{}
	idleTimer   *time.Timer
	stopReason  string
	closedAt    string
	final       *ipc.Event
	closed      chan struct{}

	stopOnce sync.Once
	inflight sync.WaitGroup
}

func (h *holder) watchTransport() {
	err := h.client.Wait()
	if err == nil {
		err = fmt.Errorf("connection closed by the server")
	}
	h.beginStop("ssh connection closed: " + err.Error())
}

func (h *holder) serveStopConn(conn *ipc.Conn) {
	var req ipc.Request
	if err := conn.ReadRequest(&req); err != nil {
		return
	}
	if req.Op != ipc.OpStop {
		_ = conn.WriteJSON(ipc.Event{Event: ipc.EventError, Message: "reserved for stop"})
		return
	}
	h.dispatchRequest(conn, req)
}

func (h *holder) serveConn(conn *ipc.Conn) {
	var req ipc.Request
	if err := conn.ReadRequest(&req); err != nil {
		return
	}
	h.dispatchRequest(conn, req)
}

func (h *holder) dispatchRequest(conn *ipc.Conn, req ipc.Request) {
	h.mu.Lock()
	if h.state != stateStopped {
		h.responders++
		defer h.replyFinished()
	}
	h.mu.Unlock()
	switch req.Op {
	case ipc.OpExec:
		h.serveExec(conn, req.Argv)
	case ipc.OpWatch:
		h.serveWatch(conn)
	case ipc.OpStatus:
		h.serveStatus(conn)
	case ipc.OpStop:
		h.serveStop(conn)
	default:
		_ = conn.WriteJSON(ipc.Event{Event: ipc.EventError, Message: "unsupported request operation"})
	}
}

func (h *holder) replyFinished() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.responders--
	if h.state == stateStopped && h.responders == 0 {
		close(h.repliesDone)
	}
}

func (h *holder) serveExec(conn *ipc.Conn, argv []string) {
	if len(argv) == 0 {
		_ = conn.WriteJSON(ipc.Event{Event: ipc.EventExit, Exit: &ipc.Exit{
			Kind:    ipc.ExitNotStarted,
			Code:    2,
			Message: "exec requires a command",
		}})
		return
	}
	command, ok := h.register(JoinQuoted(argv))
	if !ok {
		_ = conn.WriteJSON(ipc.Event{Event: ipc.EventExit, Exit: &ipc.Exit{
			Kind:    ipc.ExitNotStarted,
			Code:    1,
			Message: "the session is not accepting new commands (" + h.stopReasonText() + "); the command was not started",
		}})
		return
	}

	started := time.Now()
	remote, err := h.client.NewSession()
	if err != nil {
		exit := ipc.Exit{Kind: ipc.ExitNotStarted, Code: 1, Message: "cannot open a session on the existing connection: " + err.Error() + "; the command was not started"}
		h.complete(command, exit, time.Since(started))
		_ = conn.WriteJSON(ipc.Event{Event: ipc.EventExit, Exit: &exit})
		return
	}
	exit := runExec(remote, conn, command.Command)
	h.complete(command, exit, time.Since(started))
	_ = conn.WriteJSON(ipc.Event{Event: ipc.EventExit, Exit: &exit})
}

func (h *holder) serveStatus(conn *ipc.Conn) {
	h.mu.Lock()
	running := h.state == stateRunning
	h.mu.Unlock()
	if err := conn.WriteJSON(ipc.Event{Event: ipc.EventStatus, Running: running}); err != nil {
		return
	}
}

func (h *holder) serveWatch(conn *ipc.Conn) {
	h.mu.Lock()
	hello := ipc.Event{
		Event:     ipc.EventHello,
		Seq:       h.seq,
		Profile:   h.profile.Name,
		Target:    h.profile.Target(),
		SessionID: h.sessionID,
		PID:       os.Getpid(),
		StartedAt: h.startedAt.Format(time.RFC3339Nano),
	}
	for _, command := range h.activeCommandsLocked() {
		hello.Active = append(hello.Active, command)
	}
	stopped := h.state == stateStopped
	var final ipc.Event
	if stopped && h.final != nil {
		final = *h.final
	}
	var sub *subscriber
	if !stopped {
		sub = &subscriber{events: make(chan ipc.Event, 256), done: make(chan struct{})}
		h.subs[sub] = struct{}{}
	}
	h.mu.Unlock()

	if err := conn.WriteJSON(hello); err != nil {
		if sub != nil {
			h.removeSubscriber(sub)
		}
		return
	}
	if stopped {
		if final.Event != "" {
			_ = conn.WriteJSON(final)
		}
		return
	}

	// A watcher never sends anything after its request, so the only reliable
	// hangup signal is the peer going away. It is polled rather than read so the
	// write side of this handle is never blocked; it lets a closed console detach
	// the watcher and lets the idle timeout count from that moment.
	hangup := make(chan struct{})
	pumpDone := make(chan struct{})
	go func() {
		ticker := time.NewTicker(200 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-pumpDone:
				return
			case <-ticker.C:
				err := conn.Peek()
				if errors.Is(err, ipc.ErrPeekUnavailable) {
					// Without hangup detection the holder still serves; only the
					// closed-console idle timeout stops working.
					return
				}
				if err != nil {
					close(hangup)
					return
				}
			}
		}
	}()

	h.noteActivity()
	h.pump(conn, sub, hangup)
	close(pumpDone)
	h.removeSubscriber(sub)
}

// pump forwards events to one watcher without ever blocking the holder: a
// watcher that stops reading loses events (reported as a gap with the sequence
// numbers) instead of stalling exec or stop. The terminal stopped event is
// always delivered once.
func (h *holder) pump(conn *ipc.Conn, sub *subscriber, hangup <-chan struct{}) {
	wroteFinal := false
	write := func(ev ipc.Event) bool {
		if err := conn.WriteJSON(ev); err != nil {
			return false
		}
		if ev.Event == ipc.EventStopped {
			wroteFinal = true
		}
		return true
	}
	deliverGap := func() bool {
		dropped := sub.dropped.Swap(0)
		if dropped == 0 {
			return true
		}
		return write(ipc.Event{Event: ipc.EventGap, Dropped: int(dropped), Message: "events were dropped while this watcher was not reading"})
	}
	for {
		select {
		case ev := <-sub.events:
			if !deliverGap() || !write(ev) {
				return
			}
		case <-hangup:
			return
		case <-sub.done:
			for {
				select {
				case ev := <-sub.events:
					if !deliverGap() || !write(ev) {
						return
					}
				default:
					if !deliverGap() {
						return
					}
					if !wroteFinal {
						final := h.finalEvent()
						if final.Event == "" {
							return
						}
						if !write(final) {
							return
						}
					}
					return
				}
			}
		}
	}
}

func (h *holder) serveStop(conn *ipc.Conn) {
	if h.stopReasonText() == "" {
		_ = conn.WriteJSON(ipc.Event{Event: ipc.EventStopping, Reason: "stop requested"})
	}
	h.beginStop("stop requested")
	// The SSH connection is closed before this frame is written: "stopped"
	// never means "asked to stop".
	<-h.closed
	final := h.finalEvent()
	if final.Event != "" {
		_ = conn.WriteJSON(final)
	}
}

func (h *holder) register(command string) (ipc.Command, bool) {
	h.mu.Lock()
	if h.state != stateRunning {
		h.mu.Unlock()
		return ipc.Command{}, false
	}
	h.nextID++
	entry := ipc.Command{
		ID:        h.nextID,
		Command:   command,
		StartedAt: time.Now().UTC().Format(time.RFC3339Nano),
	}
	h.active[entry.ID] = entry
	h.inflight.Add(1)
	h.resetIdleLocked()
	h.dispatchLocked(ipc.Event{Event: ipc.EventStarted, Command: &entry})
	h.mu.Unlock()
	return entry, true
}

func (h *holder) complete(command ipc.Command, exit ipc.Exit, elapsed time.Duration) {
	h.mu.Lock()
	delete(h.active, command.ID)
	h.resetIdleLocked()
	h.dispatchLocked(ipc.Event{
		Event:     ipc.EventFinished,
		Command:   &command,
		Exit:      &exit,
		ElapsedMS: elapsed.Milliseconds(),
	})
	h.mu.Unlock()
	h.inflight.Done()
}

func (h *holder) broadcast(ev ipc.Event) ipc.Event {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.dispatchLocked(ev)
}

func (h *holder) dispatchLocked(ev ipc.Event) ipc.Event {
	h.seq++
	ev.Seq = h.seq
	for sub := range h.subs {
		select {
		case sub.events <- ev:
		default:
			sub.dropped.Add(1)
		}
	}
	return ev
}

// beginStop rejects new work, closes SSH and only then reports the session as
// disconnected. It is safe to call repeatedly.
func (h *holder) beginStop(reason string) {
	h.stopOnce.Do(func() {
		h.mu.Lock()
		h.state = stateStopping
		h.stopReason = reason
		if h.idleTimer != nil {
			h.idleTimer.Stop()
			h.idleTimer = nil
		}
		h.mu.Unlock()

		h.broadcast(ipc.Event{Event: ipc.EventStopping, Reason: reason})

		// Close the SSH connection before anything is reported as
		// disconnected. In-flight commands lose their channel here; the
		// holder never claims they were killed.
		_ = h.client.Close()

		// Let every in-flight command report its (unknown) outcome first, so a
		// watcher never sees "disconnected" before the command it was running.
		drained := make(chan struct{})
		go func() {
			h.inflight.Wait()
			close(drained)
		}()
		select {
		case <-drained:
		case <-time.After(2 * time.Second):
		}

		h.mu.Lock()
		h.state = stateStopped
		if h.responders == 0 {
			close(h.repliesDone)
		}
		h.closedAt = time.Now().UTC().Format(time.RFC3339Nano)
		final := h.dispatchLocked(ipc.Event{
			Event:     ipc.EventStopped,
			SessionID: h.sessionID,
			Target:    h.profile.Target(),
			Reason:    reason,
			Message:   "ssh connection closed at " + h.closedAt,
		})
		h.final = &final
		// Subscribers stay registered until their pump returns; they receive the
		// final event through their channel, and removeSubscriber counts them out.
		subs := make([]*subscriber, 0, len(h.subs))
		for sub := range h.subs {
			subs = append(subs, sub)
		}
		h.mu.Unlock()

		for _, sub := range subs {
			close(sub.done)
		}
		close(h.closed)
	})
}

func (h *holder) finalEvent() ipc.Event {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.final == nil {
		return ipc.Event{}
	}
	return *h.final
}

func (h *holder) stopReasonText() string {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.state == stateRunning {
		return ""
	}
	return h.stopReason
}

func (h *holder) removeSubscriber(sub *subscriber) {
	h.mu.Lock()
	delete(h.subs, sub)
	h.resetIdleLocked()
	h.mu.Unlock()
}

func (h *holder) noteActivity() {
	h.mu.Lock()
	h.resetIdleLocked()
	h.mu.Unlock()
}

// resetIdleLocked restarts the idle timeout from the configured persist value.
// It is the only place the timeout is set, so the configured value is never
// replaced by a prototype default.
func (h *holder) resetIdleLocked() {
	if h.idleDisabled || h.state != stateRunning {
		return
	}
	if h.idleTimer != nil {
		h.idleTimer.Stop()
	}
	h.idleTimer = time.AfterFunc(h.idle, h.idleExpired)
}

func (h *holder) idleExpired() {
	h.mu.Lock()
	if h.state != stateRunning {
		h.mu.Unlock()
		return
	}
	if len(h.active) > 0 || len(h.subs) > 0 {
		// In use: the timeout is idle-based, not a deadline.
		h.resetIdleLocked()
		h.mu.Unlock()
		return
	}
	reason := fmt.Sprintf("idle timeout expired (persist=%s)", h.profile.Persist)
	h.mu.Unlock()
	h.beginStop(reason)
}

func (h *holder) activeCommandsLocked() []ipc.Command {
	commands := make([]ipc.Command, 0, len(h.active))
	for id := uint64(1); id <= h.nextID; id++ {
		if command, ok := h.active[id]; ok {
			commands = append(commands, command)
		}
	}
	return commands
}
