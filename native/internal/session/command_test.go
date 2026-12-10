//go:build windows

package session

import (
	"errors"
	"reflect"
	"testing"

	"golang.org/x/crypto/ssh"

	"github.com/silver-pi-plugin/silver-remote/native/internal/ipc"
	"github.com/silver-pi-plugin/silver-remote/native/internal/sshtest"
)

func TestJoinQuotedPreservesArguments(t *testing.T) {
	argv := []string{"probe-marker", "two words", "it's", `back\slash`, "line\nbreak", ""}
	got := JoinQuoted(argv)
	want := "'probe-marker' 'two words' 'it'\\''s' 'back\\slash' 'line\nbreak' ''"
	if got != want {
		t.Fatalf("JoinQuoted() = %q, want %q", got, want)
	}

	// The fixture parses the same string with an independent implementation,
	// which proves each local argument survives as exactly one remote word.
	parsed, err := sshtest.SplitQuoted(got)
	if err != nil {
		t.Fatalf("SplitQuoted: %v", err)
	}
	if !reflect.DeepEqual(parsed, argv) {
		t.Fatalf("round trip = %q, want %q", parsed, argv)
	}
}

func TestJoinQuotedEscapesShellMetacharacters(t *testing.T) {
	argv := []string{"echo", "a; rm -rf /", "$(id)", "`id`", "> out"}
	parsed, err := sshtest.SplitQuoted(JoinQuoted(argv))
	if err != nil {
		t.Fatalf("SplitQuoted: %v", err)
	}
	if !reflect.DeepEqual(parsed, argv) {
		t.Fatalf("round trip = %q, want %q", parsed, argv)
	}
}

func TestClassifyExit(t *testing.T) {
	if got := ClassifyExit(nil); got.Kind != ipc.ExitStatus || got.Code != 0 {
		t.Fatalf("nil error = %+v", got)
	}
	status := ClassifyExit(&ssh.ExitError{})
	if status.Kind != ipc.ExitStatus {
		t.Fatalf("status = %+v", status)
	}
	missing := ClassifyExit(&ssh.ExitMissingError{})
	if missing.Kind != ipc.ExitUnknown || missing.Code != 255 || missing.Message == "" {
		t.Fatalf("missing status = %+v", missing)
	}
	broken := ClassifyExit(errors.New("use of closed network connection"))
	if broken.Kind != ipc.ExitUnknown || broken.Code != 255 || broken.Message == "" {
		t.Fatalf("broken transport = %+v", broken)
	}
}
