//go:build windows

package launch

import (
	"errors"
	"fmt"
	"io"

	"github.com/silver-pi-plugin/silver-remote/native/internal/config"
	"github.com/silver-pi-plugin/silver-remote/native/internal/ipc"
)

// Exec runs once. Only a terminal holder reply establishes the remote status.
func Exec(profile config.Profile, argv []string, in io.Reader, out, errOut io.Writer) int {
	conn, err := ipc.Dial(ipc.PipeName(profile.User, profile.Host, profile.Port))
	if err != nil {
		reportNoSession(err, profile, errOut)
		fmt.Fprintln(errOut, "pi-remote: the command was not started")
		return 1
	}
	defer conn.Close()
	unknown := func(err error) int {
		fmt.Fprintf(errOut, "pi-remote: exec stream interrupted (%v); remote outcome unknown, command not retried\n", err)
		return 255
	}
	if err := conn.WriteJSON(ipc.Request{Op: ipc.OpExec, Argv: argv}); err != nil {
		if errors.Is(err, ipc.ErrRequestTooLarge) {
			fmt.Fprintf(errOut, "pi-remote: %v; the command was not started\n", err)
			return 1
		}
		return unknown(err)
	}
	// stdin may be a console or an open pipe. The one-shot CLI exits on a
	// terminal reply even when a local read is still waiting for more input.
	inputErr := make(chan error, 1)
	go func() {
		if err := sendStdin(conn, in); err != nil && err != errHolderClosed {
			inputErr <- err
			_ = conn.Close()
		}
	}()
	for {
		var event ipc.Event
		err := conn.ReadStreamJSON(&event)
		select {
		case err := <-inputErr:
			return unknown(err)
		default:
		}
		if err != nil {
			return unknown(err)
		}
		dst := out
		switch event.Event {
		case ipc.EventStdout:
		case ipc.EventStderr:
			dst = errOut
		case ipc.EventExit:
			if event.Exit == nil {
				return unknown(fmt.Errorf("missing terminal status"))
			}
			switch event.Exit.Kind {
			case ipc.ExitStatus:
				return event.Exit.Code
			case ipc.ExitNotStarted:
				fmt.Fprintf(errOut, "pi-remote: %s\n", event.Exit.Message)
				return 1
			case ipc.ExitUnknown:
				fmt.Fprintf(errOut, "pi-remote: %s\n", event.Exit.Message)
				return 255
			}
			return unknown(fmt.Errorf("unexpected exit kind %q", event.Exit.Kind))
		default:
			return unknown(fmt.Errorf("unexpected frame %q", event.Event))
		}
		if len(event.Data) == 0 || len(event.Data) > ipc.StreamChunk {
			return unknown(fmt.Errorf("invalid %s chunk size", event.Event))
		}
		if n, err := dst.Write(event.Data); err != nil {
			return unknown(err)
		} else if n != len(event.Data) {
			return unknown(io.ErrShortWrite)
		}
	}
}

// The holder may finish before stdin. Drain any queued output and terminal
// reply when that happens. A disconnect without the reply still returns 255.
var errHolderClosed = errors.New("holder closed exec pipe")

func sendInputFrame(conn *ipc.Conn, frame ipc.StreamFrame) error {
	err := conn.WriteJSON(frame)
	if errors.Is(err, io.ErrClosedPipe) {
		return errHolderClosed
	}
	return err
}

func sendStdin(conn *ipc.Conn, in io.Reader) error {
	buf := make([]byte, ipc.StreamChunk)
	for {
		n, err := in.Read(buf)
		if n > 0 {
			if err := sendInputFrame(conn, ipc.StreamFrame{Stream: "stdin", Data: buf[:n]}); err != nil {
				return err
			}
		}
		if err == io.EOF {
			return sendInputFrame(conn, ipc.StreamFrame{Stream: "stdin", EOF: true})
		}
		if err != nil {
			return err
		}
	}
}
