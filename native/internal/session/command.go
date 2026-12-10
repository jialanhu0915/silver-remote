//go:build windows

package session

import (
	"errors"
	"strings"

	"golang.org/x/crypto/ssh"

	"github.com/silver-pi-plugin/silver-remote/native/internal/ipc"
)

// JoinQuoted renders local argv as the single command string SSH hands to the
// remote shell. Every argument is single-quoted, so spaces, quotes, backslashes
// and newlines stay inside one word: the boundary of each local argv element is
// preserved for a POSIX-compatible remote shell. This is the same contract the
// WSL front end already documents.
func JoinQuoted(argv []string) string {
	quoted := make([]string, 0, len(argv))
	for _, arg := range argv {
		quoted = append(quoted, "'"+strings.ReplaceAll(arg, "'", `'\''`)+"'")
	}
	return strings.Join(quoted, " ")
}

// ClassifyExit turns an ssh session error into what is actually known about the
// command. It never guesses: a closed channel is reported as an unknown remote
// status, because the remote process may have finished, may still be running
// after the channel died, or may have been killed with the transport.
func ClassifyExit(err error) ipc.Exit {
	if err == nil {
		return ipc.Exit{Kind: ipc.ExitStatus, Code: 0}
	}
	var exitErr *ssh.ExitError
	if errors.As(err, &exitErr) {
		return ipc.Exit{Kind: ipc.ExitStatus, Code: exitErr.ExitStatus()}
	}
	var missing *ssh.ExitMissingError
	if errors.As(err, &missing) {
		return ipc.Exit{
			Kind:    ipc.ExitUnknown,
			Code:    255,
			Message: "the remote command ended without an exit status; whether it ran is unknown",
		}
	}
	return ipc.Exit{
		Kind:    ipc.ExitUnknown,
		Code:    255,
		Message: "the connection ended before an exit status arrived (" + err.Error() + "); whether the remote command is still running is unknown",
	}
}
