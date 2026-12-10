//go:build windows

package launch

import (
	"fmt"
	"io"
	"os"

	"golang.org/x/sys/windows"
)

// MaxPasswordRunes bounds one password prompt so a stuck console cannot make
// the prototype allocate without limit.
const MaxPasswordRunes = 1024

// ReadPassword reads a password from the console with echo disabled. It refuses
// to run when stdin is not an interactive console: the prototype has exactly
// one password path, and it is a human typing on a terminal. Nothing is stored,
// echoed, logged or put in the environment.
func ReadPassword(prompt string, out io.Writer) (string, error) {
	handle := windows.Handle(os.Stdin.Fd())
	var mode uint32
	if err := windows.GetConsoleMode(handle, &mode); err != nil {
		return "", fmt.Errorf("start needs an interactive console for the password prompt, and stdin is not one: %w", err)
	}
	if err := windows.SetConsoleMode(handle, mode&^windows.ENABLE_ECHO_INPUT); err != nil {
		return "", fmt.Errorf("cannot disable console echo: %w", err)
	}
	defer func() {
		_ = windows.SetConsoleMode(handle, mode)
	}()

	fmt.Fprint(out, prompt)
	password, err := readConsoleLine(handle)
	// The user's Enter was not echoed either, so end the prompt line.
	fmt.Fprintln(out)
	if err != nil {
		return "", err
	}
	return password, nil
}

func readConsoleLine(handle windows.Handle) (string, error) {
	var line []uint16
	buffer := make([]uint16, 128)
	for {
		var read uint32
		if err := windows.ReadConsole(handle, &buffer[0], uint32(len(buffer)), &read, nil); err != nil {
			return "", fmt.Errorf("read password: %w", err)
		}
		if read == 0 {
			return "", io.EOF
		}
		for _, unit := range buffer[:read] {
			if unit == '\r' || unit == '\n' {
				return windows.UTF16ToString(line), nil
			}
			line = append(line, unit)
			if len(line) > MaxPasswordRunes {
				return "", fmt.Errorf("password is longer than %d characters", MaxPasswordRunes)
			}
		}
	}
}
