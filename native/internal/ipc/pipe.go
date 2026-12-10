//go:build windows

package ipc

import (
	"bufio"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"unsafe"

	"golang.org/x/sys/windows"
)

// pipePrefix names the control channel. The suffix is derived from the target
// identity, never from the profile name, so a profile that now points at a
// different target does not silently reuse a session opened for another one.
const pipePrefix = `\\.\pipe\silver-remote-native-v2-`

// ErrNoSession means no holder is listening for this target.
var ErrNoSession = errors.New("no session")

// ErrBusy means a holder exists but is not accepting connections right now.
var ErrBusy = errors.New("control channel is busy")

// SessionID is the identity-derived session identifier: a hash of user, host
// and port. It is stable across processes and contains no plaintext identity.
func SessionID(user, host string, port int) string {
	sum := sha256.Sum256([]byte("silver-remote-native/v1\x00" + user + "\x00" + host + "\x00" + strconv.Itoa(port)))
	return hex.EncodeToString(sum[:16])
}

// PipeName is the full named-pipe path for one target.
func PipeName(user, host string, port int) string {
	return pipePrefix + SessionID(user, host, port)
}

// StopPipeName reserves a separate listener for stop when all ordinary slots are busy.
func StopPipeName(user, host string, port int) string {
	return PipeName(user, host, port) + "-stop"
}

// Conn is one named-pipe connection. Reads and writes use synchronous wrappers
// around overlapped I/O so Close can cancel pending operations safely.
type Conn struct {
	handle windows.Handle

	writeMu sync.Mutex
	mu      sync.Mutex
	closed  bool
	pending sync.WaitGroup
	reader  *bufio.Reader
}

// operation starts overlapped I/O while holding the close lock. Close can then
// cancel every submitted operation and wait until its completion is observed.
func (c *Conn) operation(start func(*windows.Overlapped, *uint32) error) (uint32, error) {
	event, err := windows.CreateEvent(nil, 1, 0, nil)
	if err != nil {
		return 0, err
	}
	defer windows.CloseHandle(event)
	op := &windows.Overlapped{HEvent: event}
	var n uint32
	var pins runtime.Pinner
	pins.Pin(op)
	pins.Pin(&n)
	defer pins.Unpin()
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return 0, io.ErrClosedPipe
	}
	c.pending.Add(1)
	err = start(op, &n)
	c.mu.Unlock()
	defer c.pending.Done()
	if errors.Is(err, windows.ERROR_IO_PENDING) {
		err = windows.GetOverlappedResult(c.handle, op, &n, true)
	}
	return n, err
}

// Read implements io.Reader over the pipe.
func (c *Conn) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	var pin runtime.Pinner
	pin.Pin(&p[0])
	defer pin.Unpin()
	done, err := c.operation(func(op *windows.Overlapped, n *uint32) error {
		return windows.ReadFile(c.handle, p, n, op)
	})
	if err != nil {
		switch {
		case errors.Is(err, windows.ERROR_BROKEN_PIPE),
			errors.Is(err, windows.ERROR_PIPE_NOT_CONNECTED),
			errors.Is(err, windows.ERROR_NO_DATA),
			errors.Is(err, windows.ERROR_OPERATION_ABORTED),
			errors.Is(err, windows.ERROR_INVALID_HANDLE):
			return int(done), io.EOF
		case errors.Is(err, windows.ERROR_MORE_DATA):
			return int(done), nil
		}
		return int(done), err
	}
	if done == 0 {
		return 0, io.EOF
	}
	return int(done), nil
}

// Write implements io.Writer over the pipe.
func (c *Conn) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	var pin runtime.Pinner
	pin.Pin(&p[0])
	defer pin.Unpin()
	written := 0
	for written < len(p) {
		done, err := c.operation(func(op *windows.Overlapped, n *uint32) error {
			return windows.WriteFile(c.handle, p[written:], n, op)
		})
		written += int(done)
		if err != nil {
			if errors.Is(err, windows.ERROR_BROKEN_PIPE) || errors.Is(err, windows.ERROR_NO_DATA) {
				return written, io.ErrClosedPipe
			}
			return written, err
		}
		if done == 0 {
			return written, io.ErrShortWrite
		}
	}
	return written, nil
}

// Both readers share buffered bytes: stdin can arrive in the same pipe read
// as the initial exec request. A base64 StreamChunk plus its JSON envelope
// fits within 2*StreamChunk, irrespective of total stream length.
func (c *Conn) frameReader() *bufio.Reader {
	if c.reader == nil {
		c.reader = bufio.NewReaderSize(c, 2*StreamChunk)
	}
	return c.reader
}

// Limits include the newline delimiter. A watch snapshot can contain eight
// quoted commands, so its limit is larger than that of an individual request.
const maxRequestBytes = 256 << 10
const maxWatchEventBytes = 16 << 20

var ErrRequestTooLarge = errors.New("control request exceeds 256 KiB")

func (c *Conn) readBoundedJSON(v any, limit int, tooLarge error) error {
	var line []byte
	r := c.frameReader()
	for {
		part, err := r.ReadSlice('\n')
		if len(part) > limit-len(line) || (len(part) == limit-len(line) && err != nil) {
			return tooLarge
		}
		if err == nil && len(line) == 0 {
			return json.Unmarshal(part, v)
		}
		line = append(line, part...)
		if err == nil {
			return json.Unmarshal(line, v)
		}
		if err != bufio.ErrBufferFull {
			return err
		}
	}
}

func (c *Conn) ReadRequest(req *Request) error {
	return c.readBoundedJSON(req, maxRequestBytes, ErrRequestTooLarge)
}

func (c *Conn) ReadJSON(v any) error {
	return c.readBoundedJSON(v, maxWatchEventBytes, errors.New("control response exceeds 16 MiB"))
}

func (c *Conn) ReadStreamJSON(v any) error {
	line, err := c.frameReader().ReadSlice('\n')
	if err != nil {
		return err
	}
	return json.Unmarshal(line, v)
}

// WriteJSON writes one JSON frame terminated by a newline.
func (c *Conn) WriteJSON(v any) error {
	payload, err := json.Marshal(v)
	if err != nil {
		return err
	}
	if _, request := v.(Request); request && len(payload) >= maxRequestBytes {
		return ErrRequestTooLarge
	}
	payload = append(payload, '\n')
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	_, err = c.Write(payload)
	return err
}

// peekNamedPipe is PeekNamedPipe; x/sys/windows does not export it.
var peekNamedPipe = windows.NewLazySystemDLL("kernel32.dll").NewProc("PeekNamedPipe")

// ErrPeekUnavailable means this Windows build does not expose PeekNamedPipe, so
// watcher hangup cannot be observed. The holder keeps serving; only the
// closed-console idle timeout is unavailable.
var ErrPeekUnavailable = errors.New("PeekNamedPipe is not available")

// Peek reports whether the peer is still connected, without consuming data and
// without blocking.
func (c *Conn) Peek() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return io.EOF
	}
	if err := peekNamedPipe.Find(); err != nil {
		return ErrPeekUnavailable
	}
	var available uint32
	ok, _, err := peekNamedPipe.Call(uintptr(c.handle), 0, 0, uintptr(unsafe.Pointer(&available)), 0, 0)
	if ok != 0 {
		return nil
	}
	if err == nil {
		err = windows.ERROR_INVALID_HANDLE
	}
	switch {
	case errors.Is(err, windows.ERROR_BROKEN_PIPE),
		errors.Is(err, windows.ERROR_PIPE_NOT_CONNECTED),
		errors.Is(err, windows.ERROR_NO_DATA):
		return io.EOF
	}
	return err
}

// ClientProcess opens a wait-only handle while this pipe is connected. A dead
// client's unread bytes may keep PeekNamedPipe successful during backpressure.
func (c *Conn) ClientProcess() (windows.Handle, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return 0, io.ErrClosedPipe
	}
	var pid uint32
	if err := windows.GetNamedPipeClientProcessId(c.handle, &pid); err != nil {
		return 0, err
	}
	return windows.OpenProcess(windows.SYNCHRONIZE, false, pid)
}

func (c *Conn) Close() error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil
	}
	c.closed = true
	_ = windows.CancelIoEx(c.handle, nil)
	c.pending.Wait()
	return windows.CloseHandle(c.handle)
}

// Server accepts control-channel connections. Each instance of the named pipe
// serves one client, so a slow watcher cannot delay exec or stop.
type Server struct {
	name      string
	instances int
	handler   func(*Conn)
	sa        *windows.SecurityAttributes

	mu      sync.Mutex
	loops   map[*Conn]struct{}
	closing bool
	wg      sync.WaitGroup
}

// Listen creates the protected listener. instances controls how many clients
// may be connected at once.
func Listen(name string, instances int, handler func(*Conn)) (*Server, error) {
	if instances < 1 {
		instances = 1
	}
	sd, err := securityDescriptor()
	if err != nil {
		return nil, err
	}
	s := &Server{
		name:      name,
		instances: instances,
		handler:   handler,
		loops:     map[*Conn]struct{}{},
		sa: &windows.SecurityAttributes{
			Length:             uint32(unsafe.Sizeof(windows.SecurityAttributes{})),
			SecurityDescriptor: sd,
		},
	}

	first, err := s.createInstance(true)
	if err != nil {
		return nil, err
	}
	s.startLoop(first)
	for i := 1; i < instances; i++ {
		h, err := s.createInstance(false)
		if err != nil {
			s.Close()
			return nil, err
		}
		s.startLoop(h)
	}
	return s, nil
}

func (s *Server) Close() error {
	s.mu.Lock()
	s.closing = true
	for c := range s.loops {
		_ = c.Close()
	}
	s.mu.Unlock()
	s.wg.Wait()
	return nil
}
func (s *Server) createInstance(first bool) (windows.Handle, error) {
	path, err := windows.UTF16PtrFromString(s.name)
	if err != nil {
		return 0, err
	}
	flags := uint32(windows.PIPE_ACCESS_DUPLEX | windows.FILE_FLAG_OVERLAPPED)
	if first {
		flags |= windows.FILE_FLAG_FIRST_PIPE_INSTANCE
	}
	mode := uint32(windows.PIPE_TYPE_BYTE | windows.PIPE_READMODE_BYTE | windows.PIPE_WAIT | windows.PIPE_REJECT_REMOTE_CLIENTS)
	h, err := windows.CreateNamedPipe(path, flags, mode, uint32(s.instances), 64*1024, 64*1024, 0, s.sa)
	if err != nil {
		if first && (errors.Is(err, windows.ERROR_ACCESS_DENIED) || errors.Is(err, windows.ERROR_PIPE_BUSY)) {
			return 0, fmt.Errorf("control channel %s is already in use: a session for this target is already running, or another process owns the name", s.name)
		}
		return 0, fmt.Errorf("create control channel %s: %w", s.name, err)
	}
	return h, nil
}

func (s *Server) startLoop(h windows.Handle) {
	c := &Conn{handle: h}
	s.mu.Lock()
	s.loops[c] = struct{}{}
	s.wg.Add(1)
	s.mu.Unlock()
	go func() {
		defer s.wg.Done()
		for {
			_, err := c.operation(func(op *windows.Overlapped, _ *uint32) error { return windows.ConnectNamedPipe(c.handle, op) })
			connected := err == nil || errors.Is(err, windows.ERROR_PIPE_CONNECTED)
			if connected {
				s.handler(c)
			}
			s.mu.Lock()
			delete(s.loops, c)
			// A peer can disconnect before ConnectNamedPipe is posted.
			if s.closing || (!connected && !errors.Is(err, windows.ERROR_NO_DATA)) {
				_ = c.Close()
				s.mu.Unlock()
				return
			}
			_ = c.Close()
			next, err := s.createInstance(false)
			if err != nil {
				s.mu.Unlock()
				return
			}
			c = &Conn{handle: next}
			s.loops[c] = struct{}{}
			s.mu.Unlock()
		}
	}()
}

// Dial connects to an existing holder. It fails immediately when no session
// exists: the prototype never retries or reconnects.
func Dial(name string) (*Conn, error) {
	path, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return nil, err
	}
	h, err := windows.CreateFile(
		path,
		windows.GENERIC_READ|windows.GENERIC_WRITE,
		0,
		nil,
		windows.OPEN_EXISTING,
		// Identification level: a hostile server cannot impersonate this
		// process while answering the request.
		windows.SECURITY_SQOS_PRESENT|windows.SECURITY_IDENTIFICATION|windows.FILE_FLAG_OVERLAPPED,
		0,
	)
	if err != nil {
		switch {
		case errors.Is(err, windows.ERROR_FILE_NOT_FOUND), errors.Is(err, windows.ERROR_PIPE_NOT_CONNECTED):
			return nil, ErrNoSession
		case errors.Is(err, windows.ERROR_PIPE_BUSY):
			return nil, ErrBusy
		}
		return nil, fmt.Errorf("open control channel %s: %w", name, err)
	}
	if err := verifyServer(h); err != nil {
		_ = windows.CloseHandle(h)
		return nil, err
	}
	return &Conn{handle: h}, nil
}

// securityDescriptor is a protected DACL granting only the current user full
// access to the pipe.
func securityDescriptor() (*windows.SECURITY_DESCRIPTOR, error) {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return nil, fmt.Errorf("read current process user: %w", err)
	}
	sd, err := windows.SecurityDescriptorFromString("D:P(A;;GA;;;" + user.User.Sid.String() + ")")
	if err != nil {
		return nil, fmt.Errorf("build control channel ACL: %w", err)
	}
	return sd, nil
}

// verifyServer refuses to talk to a pipe that another user or another program
// created under the same name (pipe squatting).
func verifyServer(pipe windows.Handle) error {
	var pid uint32
	if err := windows.GetNamedPipeServerProcessId(pipe, &pid); err != nil {
		return fmt.Errorf("identify control channel server: %w", err)
	}
	proc, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
	if err != nil {
		return fmt.Errorf("open control channel server process %d: %w", pid, err)
	}
	defer windows.CloseHandle(proc)

	var token windows.Token
	if err := windows.OpenProcessToken(proc, windows.TOKEN_QUERY, &token); err != nil {
		return fmt.Errorf("open control channel server token: %w", err)
	}
	defer token.Close()
	serverUser, err := token.GetTokenUser()
	if err != nil {
		return fmt.Errorf("read control channel server user: %w", err)
	}
	me, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return fmt.Errorf("read current process user: %w", err)
	}
	if !strings.EqualFold(serverUser.User.Sid.String(), me.User.Sid.String()) {
		return fmt.Errorf("control channel server runs as %s, not as the current user", serverUser.User.Sid.String())
	}

	serverImage, err := processImage(proc)
	if err != nil {
		return fmt.Errorf("read control channel server image: %w", err)
	}
	self, err := os.Executable()
	if err != nil {
		return fmt.Errorf("resolve current executable: %w", err)
	}
	if !strings.EqualFold(filepath.Clean(serverImage), filepath.Clean(self)) {
		return fmt.Errorf("control channel server is %s, not this pi-remote executable", serverImage)
	}
	return nil
}

func processImage(proc windows.Handle) (string, error) {
	buf := make([]uint16, 32768)
	size := uint32(len(buf))
	if err := windows.QueryFullProcessImageName(proc, 0, &buf[0], &size); err != nil {
		return "", err
	}
	return windows.UTF16ToString(buf[:size]), nil
}
