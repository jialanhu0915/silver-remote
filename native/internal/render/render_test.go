//go:build windows

package render

import (
	"strings"
	"testing"
)

func TestEscapeKeepsPrintableASCII(t *testing.T) {
	const input = `ls -la "C:\tmp" 'a b'`
	if got := Escape(input); got != `ls -la "C:\\tmp" 'a b'` {
		t.Fatalf("Escape(%q) = %q", input, got)
	}
}

func TestEscapeDefusesTerminalControl(t *testing.T) {
	cases := []struct{ in, want string }{
		{"\x1b[2J", `\u{001b}[2J`},
		{"a\rb", `a\u{000d}b`},
		{"a\bb", `a\u{0008}b`},
		{"a\tb", `a\u{0009}b`},
		{"a\x7fb", `a\u{007f}b`},
		{"a\u202eb", `a\u{202e}b`},
		{"echo 你好", `echo \u{4f60}\u{597d}`},
	}
	for _, tc := range cases {
		if got := Escape(tc.in); got != tc.want {
			t.Errorf("Escape(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
}

func TestEscapeOutputIsPrintableASCII(t *testing.T) {
	var input strings.Builder
	for r := rune(0); r < 0x3000; r++ {
		input.WriteRune(r)
	}
	for _, r := range Escape(input.String()) {
		if r != '\n' && (r < 0x20 || r > 0x7e) {
			t.Fatalf("escaped output contains non-printable rune %U", r)
		}
	}
}
