//go:build windows

// Package render turns untrusted text (remote command strings, profile fields)
// into something safe to print on a terminal. Nothing in the native prototype
// forwards stdin or a password to a terminal, so this package only has to stop
// control-character injection: escape sequences, carriage returns, backspaces
// and Unicode direction overrides cannot survive it.
package render

import (
	"fmt"
	"strings"
)

// Escape renders s so that every byte of output is printable ASCII. Backslash
// is doubled so an escaped display cannot be confused with the original text.
// Non-ASCII runes are shown as \u{hex}, which keeps CJK commands readable as
// data without letting them alter the terminal state.
func Escape(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		switch {
		case r == '\\':
			b.WriteString(`\\`)
		case r >= 0x20 && r < 0x7f:
			b.WriteRune(r)
		case r <= 0xffff:
			fmt.Fprintf(&b, `\u{%04x}`, r)
		default:
			fmt.Fprintf(&b, `\u{%06x}`, r)
		}
	}
	return b.String()
}
