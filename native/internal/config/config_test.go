//go:build windows

package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writeConfig(t *testing.T, body string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "config.toml")
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatalf("write config: %v", err)
	}
	return path
}

func TestResolveProfile(t *testing.T) {
	path := writeConfig(t, `
default_profile = "work"

[profiles.work]
user = "alice"
host = "example.invalid"
port = 2222
known_hosts = 'C:\Users\alice\.ssh\known_hosts'
persist = "1h30m"

[profiles.other]
user = "bob"
host = "other.invalid"
`)
	cfg, err := Load(path)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	profile, err := cfg.Resolve("", true)
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if profile.Name != "work" || profile.User != "alice" || profile.Host != "example.invalid" || profile.Port != 2222 {
		t.Fatalf("unexpected profile: %+v", profile)
	}
	if profile.KnownHosts != `C:\Users\alice\.ssh\known_hosts` {
		t.Fatalf("known_hosts not preserved: %q", profile.KnownHosts)
	}
	if profile.Persist != "1h30m" {
		t.Fatalf("persist not preserved: %q", profile.Persist)
	}
	if got := profile.Target(); got != "alice@example.invalid:2222" {
		t.Fatalf("Target() = %q", got)
	}

	// exec/watch/stop must keep working while known_hosts is absent.
	other, err := cfg.Resolve("other", false)
	if err != nil {
		t.Fatalf("Resolve(other): %v", err)
	}
	if other.Port != DefaultPort || other.Persist != DefaultPersist {
		t.Fatalf("defaults not applied: %+v", other)
	}
	if _, err := cfg.Resolve("other", true); err == nil || !strings.Contains(err.Error(), "known_hosts") {
		t.Fatalf("expected known_hosts error, got %v", err)
	}
}

func TestResolveSelectsOnlyProfile(t *testing.T) {
	path := writeConfig(t, `
[profiles.solo]
user = "u"
host = "h"
`)
	cfg, err := Load(path)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	profile, err := cfg.Resolve("", false)
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if profile.Name != "solo" {
		t.Fatalf("profile = %q", profile.Name)
	}
}

func TestResolveReportsAmbiguousAndUnknownProfiles(t *testing.T) {
	path := writeConfig(t, `
[profiles.a]
user = "u"
host = "h"

[profiles.b]
user = "u"
host = "h"
`)
	cfg, err := Load(path)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if _, err := cfg.Resolve("", false); err == nil || !strings.Contains(err.Error(), "no profile selected") {
		t.Fatalf("expected selection error, got %v", err)
	}
	if _, err := cfg.Resolve("missing", false); err == nil || !strings.Contains(err.Error(), "not defined") {
		t.Fatalf("expected unknown profile error, got %v", err)
	}
}

func TestResolveRejectsInvalidFields(t *testing.T) {
	cases := []struct {
		name string
		body string
		want string
	}{
		{"missing host", "[profiles.p]\nuser = \"u\"\n", "'host' is required"},
		{"dash user", "[profiles.p]\nuser = \"-u\"\nhost = \"h\"\n", "'user' must not"},
		{"space host", "[profiles.p]\nuser = \"u\"\nhost = \"a b\"\n", "'host' must not"},
		{"port string", "[profiles.p]\nuser = \"u\"\nhost = \"h\"\nport = \"22\"\n", "'port' must be an integer"},
		{"port range", "[profiles.p]\nuser = \"u\"\nhost = \"h\"\nport = 70000\n", "'port' must be an integer"},
		{"persist", "[profiles.p]\nuser = \"u\"\nhost = \"h\"\npersist = \"soon\"\n", "'persist' must be an ssh time value"},
		{"empty known_hosts", "[profiles.p]\nuser = \"u\"\nhost = \"h\"\nknown_hosts = \"\"\n", "'known_hosts' is required"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			path := writeConfig(t, tc.body)
			cfg, err := Load(path)
			if err != nil {
				t.Fatalf("Load: %v", err)
			}
			_, err = cfg.Resolve("p", false)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("Resolve error = %v, want substring %q", err, tc.want)
			}
		})
	}
}

func TestLoadReportsMissingAndBrokenFiles(t *testing.T) {
	if _, err := Load(filepath.Join(t.TempDir(), "absent.toml")); err == nil || !strings.Contains(err.Error(), "no profile config") {
		t.Fatalf("expected missing-file error, got %v", err)
	}
	if _, err := Load(writeConfig(t, "profiles = 3\n")); err == nil {
		t.Fatal("expected a decode error for a non-table profiles value")
	}
	cfg, err := Load(writeConfig(t, "default_profile = 7\n"))
	if err == nil || !strings.Contains(err.Error(), "default_profile") {
		t.Fatalf("expected default_profile type error, got %v (%v)", err, cfg)
	}
}

func TestPathPrefersEnvironment(t *testing.T) {
	exe := `C:\opt\silver\pi-remote.exe`
	if got, want := Path("", exe), `C:\opt\silver\config.toml`; got != want {
		t.Fatalf("Path() = %q, want %q", got, want)
	}
	if got := Path(`C:\elsewhere\custom.toml`, exe); got != `C:\elsewhere\custom.toml` {
		t.Fatalf("Path() = %q", got)
	}
}

func TestParseIdle(t *testing.T) {
	cases := []struct {
		persist  string
		want     time.Duration
		disabled bool
		wantErr  bool
	}{
		{persist: "30m", want: 30 * time.Minute},
		{persist: "1h30m", want: 90 * time.Minute},
		{persist: "30", want: 30 * time.Second},
		{persist: "45s", want: 45 * time.Second},
		{persist: "2d", want: 48 * time.Hour},
		{persist: "1w", want: 7 * 24 * time.Hour},
		{persist: "yes", disabled: true},
		{persist: "no"},
		{persist: "soon", wantErr: true},
		{persist: "30x", wantErr: true},
	}
	for _, tc := range cases {
		idle, disabled, err := ParseIdle(tc.persist)
		if tc.wantErr {
			if err == nil {
				t.Fatalf("ParseIdle(%q): expected an error", tc.persist)
			}
			continue
		}
		if err != nil {
			t.Fatalf("ParseIdle(%q): %v", tc.persist, err)
		}
		if idle != tc.want || disabled != tc.disabled {
			t.Fatalf("ParseIdle(%q) = (%s, %v), want (%s, %v)", tc.persist, idle, disabled, tc.want, tc.disabled)
		}
	}
}
