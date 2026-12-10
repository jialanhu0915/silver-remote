//go:build windows

package ipc

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestSessionIDIsIdentityDerived(t *testing.T) {
	base := SessionID("alice", "example.invalid", 22)
	if got := SessionID("alice", "example.invalid", 22); got != base {
		t.Fatalf("SessionID is not stable: %q vs %q", got, base)
	}
	for _, other := range []string{
		SessionID("bob", "example.invalid", 22),
		SessionID("alice", "other.invalid", 22),
		SessionID("alice", "example.invalid", 2222),
	} {
		if other == base {
			t.Fatalf("SessionID ignores identity: %q", other)
		}
	}
	if len(base) != 32 {
		t.Fatalf("SessionID length = %d", len(base))
	}
	if name := PipeName("alice", "example.invalid", 22); name != `\\.\pipe\silver-remote-native-v1-`+base {
		t.Fatalf("PipeName = %q", name)
	}
}

func TestListenDialRoundTrip(t *testing.T) {
	name := PipeName("round", "trip", 1)
	server, err := Listen(name, 2, func(conn *Conn) {
		var request Request
		if err := conn.ReadJSON(&request); err != nil {
			return
		}
		_ = conn.WriteJSON(Event{Event: EventStopped, Reason: request.Op})
	})
	if err != nil {
		t.Fatalf("Listen: %v", err)
	}
	defer server.Close()

	// Two concurrent clients: a slow one must not block the second.
	slow, err := Dial(name)
	if err != nil {
		t.Fatalf("Dial (slow): %v", err)
	}
	defer slow.Close()

	fast, err := Dial(name)
	if err != nil {
		t.Fatalf("Dial (fast): %v", err)
	}
	defer fast.Close()

	if err := fast.WriteJSON(Request{Op: OpStop}); err != nil {
		t.Fatalf("WriteJSON: %v", err)
	}
	var event Event
	if err := fast.ReadJSON(&event); err != nil {
		t.Fatalf("ReadJSON: %v", err)
	}
	if event.Event != EventStopped || event.Reason != OpStop {
		t.Fatalf("unexpected event: %+v", event)
	}
}

func TestDialReportsMissingSession(t *testing.T) {
	_, err := Dial(PipeName("no", "session", 1))
	if !errors.Is(err, ErrNoSession) {
		t.Fatalf("Dial error = %v, want ErrNoSession", err)
	}
}

func TestListenRefusesSquattedName(t *testing.T) {
	name := PipeName("squat", "test", 1)
	path, err := windows.UTF16PtrFromString(name)
	if err != nil {
		t.Fatalf("UTF16PtrFromString: %v", err)
	}
	squatter, err := windows.CreateNamedPipe(path, windows.PIPE_ACCESS_DUPLEX,
		windows.PIPE_TYPE_BYTE|windows.PIPE_READMODE_BYTE|windows.PIPE_WAIT, 1, 4096, 4096, 0, nil)
	if err != nil {
		t.Fatalf("create squatter pipe: %v", err)
	}
	defer windows.CloseHandle(squatter)

	_, err = Listen(name, 1, func(*Conn) {})
	if err == nil {
		t.Fatal("Listen accepted a name another process already owns")
	}
	if msg := fmt.Sprint(err); !strings.Contains(msg, "already in use") {
		t.Fatalf("Listen error = %q", msg)
	}
}

func TestServerCloseCancelsIdleRead(t *testing.T) {
	name := PipeName("close", "idle-read", 1)
	reading := make(chan struct{})
	server, err := Listen(name, 1, func(conn *Conn) {
		close(reading)
		var request Request
		_ = conn.ReadJSON(&request)
	})
	if err != nil {
		t.Fatalf("Listen: %v", err)
	}
	client, err := Dial(name)
	if err != nil {
		_ = server.Close()
		t.Fatalf("Dial: %v", err)
	}
	defer client.Close()

	<-reading
	if err := server.Close(); err != nil {
		t.Fatalf("Close with idle client: %v", err)
	}
	if other, err := Dial(name); !errors.Is(err, ErrNoSession) {
		if other != nil {
			_ = other.Close()
		}
		t.Fatalf("Dial after Close with original client still open: %v", err)
	}
}

func TestServerClosePreservesUnreadFinalFrame(t *testing.T) {
	name := PipeName("close", "final-frame", 1)
	written := make(chan error, 1)
	server, err := Listen(name, 1, func(conn *Conn) {
		written <- conn.WriteJSON(Event{Event: EventStopped, Reason: "final"})
	})
	if err != nil {
		t.Fatalf("Listen: %v", err)
	}
	client, err := Dial(name)
	if err != nil {
		_ = server.Close()
		t.Fatalf("Dial: %v", err)
	}
	defer client.Close()

	if err := <-written; err != nil {
		t.Fatalf("WriteJSON: %v", err)
	}
	if err := server.Close(); err != nil {
		t.Fatalf("Close before client reads: %v", err)
	}
	var event Event
	if err := client.ReadJSON(&event); err != nil {
		t.Fatalf("ReadJSON after Close: %v", err)
	}
	if event.Event != EventStopped || event.Reason != "final" {
		t.Fatalf("unexpected final event: %+v", event)
	}
}

func TestServerCloseUnblocksDial(t *testing.T) {
	name := PipeName("close", "test", 1)
	server, err := Listen(name, 1, func(*Conn) {})
	if err != nil {
		t.Fatalf("Listen: %v", err)
	}
	if err := server.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for {
		_, err := Dial(name)
		if errors.Is(err, ErrNoSession) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("channel still reachable after Close: %v", err)
		}
		time.Sleep(20 * time.Millisecond)
	}
}
