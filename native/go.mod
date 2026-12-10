// Windows-only Go module for the native pi-remote prototype. It is separate
// from the Node package: the Node CLI, the WSL kernel and the Pi adapter do not
// import it and are not changed by it.
module github.com/silver-pi-plugin/silver-remote/native

go 1.26.0

require (
	github.com/BurntSushi/toml v1.6.0
	golang.org/x/crypto v0.57.0
	golang.org/x/sys v0.48.0
)
