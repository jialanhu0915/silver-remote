//go:build windows

// Package config resolves one connection profile from the config.toml that the
// WSL front end also uses: default_profile plus [profiles.NAME] tables with
// user, host, port, known_hosts and persist. The file is read-only and never
// holds a password.
//
// There is deliberately no APPDATA or per-user state directory: the file is
// either config.toml next to the executable or the file named by
// PI_REMOTE_CONFIG.
package config

import (
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/BurntSushi/toml"
)

const (
	// EnvPath names an explicit config file, mirroring the existing CLI.
	EnvPath = "PI_REMOTE_CONFIG"
	// FileName is the config file looked up next to the executable.
	FileName = "config.toml"
	// DefaultPort matches the WSL front end.
	DefaultPort = 22
	// DefaultPersist matches the WSL front end.
	DefaultPersist = "30m"
)

// ssh time format: one or more <number><unit> components, or yes/no.
var persistPattern = regexp.MustCompile(`^(?:yes|no|(?:[0-9]+[smhdwSMHDW]?)+)$`)

// A leading dash would be read as an option and whitespace cannot be part of a
// user or host name.
var safeTokenPattern = regexp.MustCompile(`^[^\s-]\S*$`)

// Profile is one resolved target. Everything the native prototype connects to
// comes from these fields; no ssh_config alias, local user name or other
// heuristic is consulted.
type Profile struct {
	Name            string
	User            string
	Host            string
	Port            int
	KnownHosts      string
	Persist         string
	WSLDistribution string
}

// Target is the identity triple that must be shown to the user and is the only
// input to the session identifier.
func (p Profile) Target() string {
	return fmt.Sprintf("%s@%s:%d", p.User, p.Host, p.Port)
}

// Config is a loaded config file.
type Config struct {
	Path           string
	DefaultProfile string
	profiles       map[string]map[string]any
}

// Path returns the config file path: PI_REMOTE_CONFIG when set, otherwise
// config.toml beside the executable.
func Path(envValue, executable string) string {
	if envValue != "" {
		return envValue
	}
	return filepath.Join(filepath.Dir(executable), FileName)
}

// Load reads and validates the shape of the config file. Individual profiles
// are validated by Resolve so that exec/watch/stop can keep working for a
// profile whose unrelated fields are broken.
func Load(path string) (*Config, error) {
	text, err := os.ReadFile(path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, fmt.Errorf("no profile config at %s: create it (see config.example.toml) or set %s", path, EnvPath)
		}
		return nil, fmt.Errorf("cannot read profile config %s: %w", path, err)
	}

	var raw struct {
		DefaultProfile any `toml:"default_profile"`
		Profiles       any `toml:"profiles"`
	}
	if _, err := toml.Decode(string(text), &raw); err != nil {
		return nil, fmt.Errorf("invalid profile config %s: %w", path, err)
	}

	cfg := &Config{Path: path, profiles: map[string]map[string]any{}}
	if raw.DefaultProfile != nil {
		name, ok := raw.DefaultProfile.(string)
		if !ok {
			return nil, fmt.Errorf("invalid profile config %s: 'default_profile' must be a string", path)
		}
		cfg.DefaultProfile = name
	}
	switch profiles := raw.Profiles.(type) {
	case nil:
	case map[string]any:
		for name, value := range profiles {
			table, ok := value.(map[string]any)
			if !ok {
				return nil, fmt.Errorf("invalid profile config %s: profile '%s' must be a table", path, name)
			}
			cfg.profiles[name] = table
		}
	default:
		return nil, fmt.Errorf("invalid profile config %s: 'profiles' must be a table", path)
	}
	return cfg, nil
}

// Names lists the defined profiles in stable order.
func (c *Config) Names() []string {
	names := make([]string, 0, len(c.profiles))
	for name := range c.profiles {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

func (c *Config) listNames() string {
	names := c.Names()
	if len(names) == 0 {
		return "none"
	}
	return strings.Join(names, ", ")
}

// Resolve selects and validates one profile. requireKnownHosts is true only for
// a command that opens a connection, matching the WSL front end.
func (c *Config) Resolve(requested string, requireKnownHosts bool) (Profile, error) {
	name, err := c.selectName(requested)
	if err != nil {
		return Profile{}, err
	}
	table := c.profiles[name]
	where := fmt.Sprintf("profile '%s' in %s", name, c.Path)

	user, err := requireString(table, "user", where)
	if err != nil {
		return Profile{}, err
	}
	host, err := requireString(table, "host", where)
	if err != nil {
		return Profile{}, err
	}
	if !safeTokenPattern.MatchString(user) {
		return Profile{}, fmt.Errorf("%s: 'user' must not be empty, contain whitespace or start with '-'", where)
	}
	if !safeTokenPattern.MatchString(host) {
		return Profile{}, fmt.Errorf("%s: 'host' must not be empty, contain whitespace or start with '-'", where)
	}

	profile := Profile{Name: name, User: user, Host: host, Port: DefaultPort}

	if portValue, ok := table["port"]; ok {
		port, ok := portValue.(int64)
		if !ok || port < 1 || port > 65535 {
			return Profile{}, fmt.Errorf("%s: 'port' must be an integer between 1 and 65535", where)
		}
		profile.Port = int(port)
	}

	profile.Persist = DefaultPersist
	if persistValue, ok := table["persist"]; ok {
		persist, ok := persistValue.(string)
		if !ok || !persistPattern.MatchString(persist) {
			return Profile{}, fmt.Errorf("%s: 'persist' must be an ssh time value such as '30m', or 'yes'/'no' (got %v)", where, persistValue)
		}
		profile.Persist = persist
	}

	if _, ok := table["known_hosts"]; ok {
		knownHosts, err := requireString(table, "known_hosts", where)
		if err != nil {
			return Profile{}, err
		}
		profile.KnownHosts = knownHosts
	} else if requireKnownHosts {
		return Profile{}, fmt.Errorf("%s: 'known_hosts' is required to open a connection", where)
	}

	if distroValue, ok := table["wsl_distribution"]; ok {
		distro, ok := distroValue.(string)
		if !ok || strings.TrimSpace(distro) == "" {
			return Profile{}, fmt.Errorf("%s: 'wsl_distribution' must be a non-empty string when set", where)
		}
		profile.WSLDistribution = distro
	}

	return profile, nil
}

func (c *Config) selectName(requested string) (string, error) {
	if requested != "" {
		if _, ok := c.profiles[requested]; !ok {
			return "", fmt.Errorf("profile '%s' is not defined in %s (available: %s)", requested, c.Path, c.listNames())
		}
		return requested, nil
	}
	if c.DefaultProfile != "" {
		if _, ok := c.profiles[c.DefaultProfile]; !ok {
			return "", fmt.Errorf("default_profile '%s' is not defined in %s (available: %s)", c.DefaultProfile, c.Path, c.listNames())
		}
		return c.DefaultProfile, nil
	}
	names := c.Names()
	if len(names) == 1 {
		return names[0], nil
	}
	if len(names) == 0 {
		return "", fmt.Errorf("no profiles defined in %s", c.Path)
	}
	return "", fmt.Errorf("no profile selected: pass --profile NAME or set default_profile in %s (available: %s)", c.Path, c.listNames())
}

func requireString(table map[string]any, key, where string) (string, error) {
	value, ok := table[key]
	if !ok {
		return "", fmt.Errorf("%s: '%s' is required and must be a non-empty string", where, key)
	}
	text, ok := value.(string)
	if !ok || text == "" {
		return "", fmt.Errorf("%s: '%s' is required and must be a non-empty string", where, key)
	}
	return text, nil
}

// ParseIdle converts an ssh ControlPersist value into the holder's idle
// timeout. "yes" disables the timeout, "no" expires as soon as the session
// becomes idle. The configured value is used as-is; the prototype never
// substitutes a different timeout.
func ParseIdle(persist string) (idle time.Duration, disabled bool, err error) {
	switch persist {
	case "yes":
		return 0, true, nil
	case "no":
		return 0, false, nil
	}
	if !persistPattern.MatchString(persist) {
		return 0, false, fmt.Errorf("unsupported persist value %q", persist)
	}
	const maxIdle = 365 * 24 * time.Hour
	var total time.Duration
	number := 0
	digits := 0
	for _, r := range persist {
		if r >= '0' && r <= '9' {
			number = number*10 + int(r-'0')
			digits++
			if digits > 9 {
				return 0, false, fmt.Errorf("unsupported persist value %q: number too large", persist)
			}
			continue
		}
		if digits == 0 {
			return 0, false, fmt.Errorf("unsupported persist value %q", persist)
		}
		var unit time.Duration
		switch strings.ToLower(string(r)) {
		case "s":
			unit = time.Second
		case "m":
			unit = time.Minute
		case "h":
			unit = time.Hour
		case "d":
			unit = 24 * time.Hour
		case "w":
			unit = 7 * 24 * time.Hour
		default:
			return 0, false, fmt.Errorf("unsupported persist unit in %q", persist)
		}
		total += time.Duration(number) * unit
		number, digits = 0, 0
	}
	if digits > 0 {
		// ssh reads a bare number as seconds, so "30" and "30s" agree.
		total += time.Duration(number) * time.Second
	}
	if total > maxIdle {
		return 0, false, fmt.Errorf("persist value %q is longer than a year", persist)
	}
	return total, false, nil
}
