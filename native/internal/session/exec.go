//go:build windows

package session

import (
	"errors"
	"fmt"
	"io"
	"time"

	"golang.org/x/crypto/ssh"
	"golang.org/x/sys/windows"

	"github.com/silver-pi-plugin/silver-remote/native/internal/ipc"
)

func runExec(remote *ssh.Session, conn *ipc.Conn, command string) ipc.Exit {
	defer remote.Close()
	stdin, err := remote.StdinPipe()
	if err != nil {
		return ipc.Exit{Kind: ipc.ExitNotStarted, Code: 1, Message: "cannot open remote stdin; the command was not started"}
	}

	// Wait joins both SSH output copies, even for a nonzero remote status.
	// Remember stream failures separately: Wait prioritizes a remote ExitError.
	failed := make(chan error, 1)
	abort := func(err error) {
		select {
		case failed <- err:
			_ = remote.Close() // only this command's channel
		default:
		}
	}
	remote.Stdout = outputWriter{conn, ipc.EventStdout, abort}
	remote.Stderr = outputWriter{conn, ipc.EventStderr, abort}
	peer, err := conn.ClientProcess()
	if err != nil {
		return ipc.Exit{Kind: ipc.ExitNotStarted, Code: 1, Message: "cannot observe exec client; the command was not started"}
	}
	if err := remote.Start(command); err != nil {
		_ = windows.CloseHandle(peer)
		return ClassifyExit(err)
	}
	// A command may exit while its caller still has stdin open. The pipe
	// handler closes conn after its final reply, releasing a pending input read.
	go func() {
		if err := forwardStdin(conn, stdin); err != nil {
			abort(err)
		}
	}()
	// The stdin pump cannot detect peer loss after EOF or while blocked on the
	// SSH window. Observe the local pipe independently for the lifetime of exec.
	finished := make(chan struct{})
	defer close(finished)
	go func() {
		defer windows.CloseHandle(peer)
		ticker := time.NewTicker(200 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-finished:
				return
			case <-ticker.C:
				state, err := windows.WaitForSingleObject(peer, 0)
				if err != nil || state == windows.WAIT_OBJECT_0 {
					abort(errors.New("exec client process is unavailable"))
					return
				}
				if err := conn.Peek(); err != nil {
					abort(fmt.Errorf("observe exec client: %w", err))
					return
				}
			}
		}
	}()
	exit := ClassifyExit(remote.Wait())
	select {
	case err := <-failed:
		return ipc.Exit{Kind: ipc.ExitUnknown, Code: 255, Message: fmt.Sprintf("exec stream interrupted (%v); remote outcome unknown", err)}
	default:
		return exit
	}
}

func forwardStdin(conn *ipc.Conn, stdin io.WriteCloser) error {
	for {
		var frame ipc.StreamFrame
		if err := conn.ReadStreamJSON(&frame); err != nil {
			return fmt.Errorf("read stdin frame: %w", err)
		}
		if frame.Stream != "stdin" || len(frame.Data) > ipc.StreamChunk || frame.EOF != (len(frame.Data) == 0) {
			return errors.New("invalid stdin frame")
		}
		if frame.EOF {
			// EOF from SSH itself means the peer already closed this channel.
			err := stdin.Close()
			if errors.Is(err, io.EOF) {
				return nil
			}
			return err
		}
		if _, err := stdin.Write(frame.Data); err != nil {
			if errors.Is(err, io.EOF) {
				return nil // peer finished early; Wait determines its status
			}
			return err
		}
	}
}

type outputWriter struct {
	conn  *ipc.Conn
	event string
	abort func(error)
}

func (w outputWriter) Write(p []byte) (int, error) {
	written := 0
	for len(p) > 0 {
		n := min(len(p), ipc.StreamChunk)
		if err := w.conn.WriteJSON(ipc.Event{Event: w.event, Data: p[:n]}); err != nil {
			w.abort(err)
			return written, err
		}
		written += n
		p = p[n:]
	}
	return written, nil
}
