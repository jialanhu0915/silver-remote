//go:build windows

package launch

import (
	"fmt"
	"io"

	"github.com/silver-pi-plugin/silver-remote/native/internal/ipc"
	"github.com/silver-pi-plugin/silver-remote/native/internal/render"
)

// printEvent renders one holder event. Every value that came from the remote
// side or from the config file is escaped first, so a command cannot inject
// terminal control sequences (or anything else) into the watcher's console.
// The prototype captures no stdin and no password, so neither can appear here.
func printEvent(out io.Writer, event ipc.Event) {
	switch event.Event {
	case ipc.EventHello:
		fmt.Fprintf(out, "pi-remote: watching profile '%s' -> %s (holder pid %d, session %s, connected %s)\n",
			render.Escape(event.Profile), render.Escape(event.Target), event.PID, event.SessionID, event.StartedAt)
		if len(event.Active) == 0 {
			fmt.Fprintln(out, "pi-remote: no command is running right now")
		}
		for _, command := range event.Active {
			fmt.Fprintf(out, "pi-remote: active #%d since %s: '%s'\n", command.ID, command.StartedAt, render.Escape(command.Command))
		}
	case ipc.EventStarted:
		if event.Command != nil {
			fmt.Fprintf(out, "pi-remote: started #%d at %s: '%s'\n", event.Command.ID, event.Command.StartedAt, render.Escape(event.Command.Command))
		}
	case ipc.EventFinished:
		if event.Command == nil {
			return
		}
		switch {
		case event.Exit == nil:
			fmt.Fprintf(out, "pi-remote: finished #%d after %dms: outcome not reported\n", event.Command.ID, event.ElapsedMS)
		case event.Exit.Kind == ipc.ExitStatus:
			fmt.Fprintf(out, "pi-remote: finished #%d after %dms: exit status %d\n", event.Command.ID, event.ElapsedMS, event.Exit.Code)
		default:
			fmt.Fprintf(out, "pi-remote: finished #%d after %dms: %s\n", event.Command.ID, event.ElapsedMS, render.Escape(event.Exit.Message))
		}
	case ipc.EventGap:
		fmt.Fprintf(out, "pi-remote: note: %d event(s) dropped while this watcher was not reading; sequence numbers show the gap\n", event.Dropped)
	case ipc.EventStopping:
		fmt.Fprintf(out, "pi-remote: stopping: %s\n", render.Escape(event.Reason))
	case ipc.EventStopped:
		fmt.Fprintf(out, "pi-remote: disconnected: %s\n", render.Escape(event.Reason))
	case ipc.EventError:
		fmt.Fprintf(out, "pi-remote: holder error: %s\n", render.Escape(event.Message))
	}
}
