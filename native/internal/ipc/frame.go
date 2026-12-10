//go:build windows

// Package ipc is the local control channel between the detached holder and the
// pi-remote commands. A Windows byte-mode named pipe carries newline-delimited
// JSON frames in both directions. Only the current local Windows user may
// connect. Authentication uses a separate inherited pipe.
package ipc

// Request operations.
const (
	OpExec   = "exec"
	OpWatch  = "watch"
	OpStop   = "stop"
	OpStatus = "status"
)

// StreamChunk bounds local exec stream frames to keep control-channel memory bounded.
const StreamChunk = 16 << 10

// StreamFrame carries one bounded stdin chunk. EOF is explicit so an
// empty stdin stream is distinct from an incomplete transport.
type StreamFrame struct {
	Stream string `json:"stream"`
	Data   []byte `json:"data,omitempty"`
	EOF    bool   `json:"eof,omitempty"`
}

// Event kinds.
const (
	EventHello    = "hello"
	EventStarted  = "started"
	EventFinished = "finished"
	EventStopping = "stopping"
	EventStopped  = "stopped"
	EventGap      = "gap"
	EventExit     = "exit"
	EventError    = "error"
	EventStatus   = "status"
	EventStdout   = "stdout"
	EventStderr   = "stderr"
)

// Exit kinds for one command.
const (
	// ExitStatus means the remote shell reported this status.
	ExitStatus = "status"
	// ExitUnknown means the connection ended before a status arrived; it says
	// nothing about whether the remote process is still running.
	ExitUnknown = "unknown"
	// ExitNotStarted means the holder refused or could not open a channel, so
	// the command never ran.
	ExitNotStarted = "not-started"
)

// Request is the first frame a client sends.
type Request struct {
	Op   string   `json:"op"`
	Argv []string `json:"argv,omitempty"`
}

// Command identifies one exec in progress or finished.
type Command struct {
	ID        uint64 `json:"id"`
	Command   string `json:"command"`
	StartedAt string `json:"started_at"`
}

// Exit reports what is known about one command's end.
type Exit struct {
	Kind    string `json:"kind"`
	Code    int    `json:"code,omitempty"`
	Message string `json:"message,omitempty"`
}

// Event is any frame the holder sends back.
type Event struct {
	Event     string    `json:"event"`
	Seq       uint64    `json:"seq,omitempty"`
	Profile   string    `json:"profile,omitempty"`
	Target    string    `json:"target,omitempty"`
	SessionID string    `json:"session_id,omitempty"`
	PID       int       `json:"pid,omitempty"`
	StartedAt string    `json:"started_at,omitempty"`
	Command   *Command  `json:"command,omitempty"`
	Active    []Command `json:"active,omitempty"`
	Exit      *Exit     `json:"exit,omitempty"`
	ElapsedMS int64     `json:"elapsed_ms,omitempty"`
	Dropped   int       `json:"dropped,omitempty"`
	Reason    string    `json:"reason,omitempty"`
	Message   string    `json:"message,omitempty"`
	Running   bool      `json:"running,omitempty"`
	Data      []byte    `json:"data,omitempty"`
}
