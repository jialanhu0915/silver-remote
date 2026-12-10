//go:build windows

package cli

import (
	"reflect"
	"strings"
	"testing"
)

func TestParseInvocation(t *testing.T) {
	cases := []struct {
		argv []string
		want invocation
	}{
		{[]string{"start"}, invocation{command: "start"}},
		{[]string{"start", "--profile", "work"}, invocation{command: "start", profile: "work"}},
		{[]string{"start", "--persist", "1h30m"}, invocation{command: "start", persist: "1h30m"}},
		{[]string{"watch", "--profile", "w"}, invocation{command: "watch", profile: "w"}},
		{[]string{"status", "--profile", "w"}, invocation{command: "status", profile: "w"}},
		{[]string{"--version"}, invocation{version: true}},
		{[]string{"stop"}, invocation{command: "stop"}},
		{[]string{"exec", "--", "ls", "-la"}, invocation{command: "exec", execArgv: []string{"ls", "-la"}}},
		{[]string{"exec", "--profile", "w", "--", "ls", "--profile", "x"}, invocation{command: "exec", profile: "w", execArgv: []string{"ls", "--profile", "x"}}},
		{[]string{"exec", "ls"}, invocation{command: "exec", execArgv: []string{"ls"}}},
		{[]string{"holder", "--config", `C:\c.toml`, "--profile", "w"}, invocation{command: "holder", configPath: `C:\c.toml`, profile: "w"}},
		{[]string{"--help"}, invocation{help: true}},
		{[]string{"start", "-h"}, invocation{command: "start", help: true}},
	}
	for _, tc := range cases {
		got, err := parse(tc.argv)
		if err != nil {
			t.Fatalf("parse(%q): %v", tc.argv, err)
		}
		if !reflect.DeepEqual(got, tc.want) {
			t.Fatalf("parse(%q) = %+v, want %+v", tc.argv, got, tc.want)
		}
	}
}

func TestParseRejectsUsageErrors(t *testing.T) {
	cases := []struct {
		argv []string
		want string
	}{
		{nil, "missing command"},
		{[]string{"frobnicate"}, "unknown command"},
		{[]string{"exec"}, "exec requires a command"},
		{[]string{"start", "--persist"}, "--persist requires a value"},
		{[]string{"start", "--persist", "soon"}, "invalid --persist value"},
		{[]string{"watch", "--persist", "30m"}, "only valid for 'start'"},
		{[]string{"start", "extra"}, "unexpected argument"},
		{[]string{"stop", "--config", "x"}, "--config is internal"},
		{[]string{"start", "--profile"}, "--profile requires a value"},
		{[]string{"holder", "--profile", "w"}, "needs --config and --profile"},
	}
	for _, tc := range cases {
		_, err := parse(tc.argv)
		if err == nil || !strings.Contains(err.Error(), tc.want) {
			t.Fatalf("parse(%q) error = %v, want substring %q", tc.argv, err, tc.want)
		}
	}
}
