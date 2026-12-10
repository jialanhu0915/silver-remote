//go:build windows

// Command pi-remote is the native Windows prototype: one detached, authenticated
// SSH connection that start/watch/exec/stop reuse through a local named pipe.
package main

import (
	"os"

	"github.com/silver-pi-plugin/silver-remote/native/internal/cli"
)

func main() {
	os.Exit(cli.Main(os.Args[1:]))
}
