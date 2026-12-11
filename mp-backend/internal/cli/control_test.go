package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

func catalog(t *testing.T) *commands {
	t.Helper()
	return newCommands()
}

// Production servers subscribe the same way, using typed command adapters.
func prepareTestDispatcher(commands *commands, owner *CLI, handlers map[string]wireHandler, ordinary context.Context) (*dispatcher, error) {
	d := newCommandDispatcher(commands, owner)
	for name, handler := range handlers {
		if err := d.subscribe(name, handler); err != nil {
			return nil, err
		}
	}
	return d, d.prepare(ordinary)
}

type emitFrame func(name, message string, data map[string]any) error
type handlerFixture func(context.Context, map[string]any, emitFrame) (Reply, error)

func (f handlerFixture) run(ctx context.Context, params map[string]any) error {
	out := ctx.Value(streamKey{}).(*stream)
	reply, err := f(ctx, params, out.emit)
	if err != nil {
		return err
	}
	return out.end(reply, 0)
}

func handlers(c *commands, echo handlerFixture) map[string]wireHandler {
	m := make(map[string]wireHandler)
	for _, name := range c.Names() {
		cmd, _ := c.Command(name)
		if cmd.Execution == "remote" {
			m[name] = func(context.Context, map[string]any) error {
				return errors.New("unexpected command")
			}
		}
	}
	m["echo"] = echo.run
	return m
}

func serve(t *testing.T, h http.Handler) string {
	t.Helper()
	// A short pathname also fits Unix socket limits with long test names.
	dir, err := os.MkdirTemp("", "mpcrm-control-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	path := filepath.Join(dir, "control.sock")
	ln, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	s := newServer(h)
	done := make(chan error, 1)
	go func() { done <- s.Serve(ln) }()
	t.Cleanup(func() { s.Close(); <-done })
	return path
}

func TestUnixStreaming(t *testing.T) {
	c := catalog(t)
	received := make(chan string, 2)
	release := make(chan struct{})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	echo := func(ctx context.Context, p map[string]any, emit emitFrame) (Reply, error) {
		if p["count"] != int64(3) {
			return Reply{}, errors.New("missing server default")
		}
		if err := emit("unlisted.progress", p["text"].(string), map[string]any{"index": int64(1), "text": p["text"]}); err != nil {
			return Reply{}, err
		}
		select {
		case <-ctx.Done():
			return Reply{}, ctx.Err()
		case <-release:
			return Reply{Message: "finished", Data: map[string]any{"count": int64(1)}}, nil
		}
	}
	d, err := prepareTestDispatcher(c, nil, handlers(c, echo), context.Background())
	if err != nil {
		t.Fatal(err)
	}
	client := newClient(serve(t, d), c)
	var wg sync.WaitGroup
	for _, msg := range []string{"a {name} \"quote\"\nпуть\\to", strings.Repeat("x", 50000)} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			var types []string
			err := client.Call(ctx, "echo", map[string]any{"text": msg}, func(e Event) error {
				types = append(types, e.Type)
				if e.Type == "event" {
					if e.Data["text"] != msg || e.Message != msg || e.Event != "unlisted.progress" {
						return errors.New("mixed streams or corrupt string")
					}
					received <- msg
				}
				return nil
			})
			if err != nil || strings.Join(types, ",") != "event,result" {
				t.Errorf("stream %v: %v", types, err)
			}
		}()
	}
	for range 2 {
		select {
		case <-received:
		case <-ctx.Done():
			t.Fatal("first events did not arrive before completion")
		}
	}
	close(release)
	wg.Wait()
}

func TestRequestRejection(t *testing.T) {
	c := catalog(t)
	ordinary, stop := context.WithCancel(context.Background())
	defer stop()
	echo := func(context.Context, map[string]any, emitFrame) (Reply, error) {
		t.Error("rejected request ran handler")
		return Reply{}, nil
	}
	d, err := prepareTestDispatcher(c, nil, handlers(c, echo), ordinary)
	if err != nil {
		t.Fatal(err)
	}
	client := newClient(serve(t, d), c)
	valid := fmt.Sprintf(`{"protocolVersion":%d,"command":"echo","params":{"text":"x"}}`, c.Version())
	for _, tc := range []struct {
		body, method, media string
		status              int
		code                string
	}{
		{valid, "GET", "application/json", 405, "INVALID_REQUEST"},
		{valid, "POST", "text/plain", 415, "INVALID_REQUEST"},
		{valid + valid, "POST", "application/json", 400, "INVALID_REQUEST"},
		{strings.Replace(valid, `"command"`, `"command":"echo","command"`, 1), "POST", "application/json", 400, "INVALID_REQUEST"},
		{strings.Replace(valid, "protocolVersion", "ProtocolVersion", 1), "POST", "application/json", 400, "INVALID_REQUEST"},
		{strings.Replace(valid, `"x"`, "\"\xff\"", 1), "POST", "application/json", 400, "INVALID_REQUEST"},
		{strings.Replace(valid, "echo", "start", 1), "POST", "application/json", 404, "UNKNOWN_COMMAND"},
		{strings.Replace(valid, fmt.Sprintf(":%d,", c.Version()), fmt.Sprintf(":%d,", c.Version()+1), 1), "POST", "application/json", 409, "PROTOCOL_MISMATCH"},
		{strings.Replace(valid, `"x"`, `null`, 1), "POST", "application/json", 400, "INVALID_PARAMS"},
		{strings.Replace(valid, `"text"`, `"unknown"`, 1), "POST", "application/json", 400, "INVALID_PARAMS"},
		{strings.Repeat(" ", 65<<10), "POST", "application/json", 413, "REQUEST_TOO_LARGE"},
	} {
		req, _ := http.NewRequest(tc.method, "http://unix/command", strings.NewReader(tc.body))
		req.Header.Set("Content-Type", tc.media)
		resp, err := client.http.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		b, err := io.ReadAll(resp.Body)
		resp.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		var e Event
		if err := json.Unmarshal(b, &e); err != nil {
			t.Fatal(err)
		}
		if resp.StatusCode != tc.status || e.Type != "result" || e.OK == nil || *e.OK || e.Error == nil || e.Error.Code != tc.code || bytes.Count(b, []byte("\n")) != 1 {
			t.Errorf("%d %s, expected %d %s", resp.StatusCode, b, tc.status, tc.code)
		}
		if tc.status == 405 && resp.Header.Get("Allow") != "POST" {
			t.Error("missing Allow")
		}
	}
	stop()
	err = client.Call(context.Background(), "echo", map[string]any{"text": "x"}, func(Event) error { return nil })
	var ce *CommandError
	if !errors.As(err, &ce) || ce.Code != "APPLICATION_STOPPING" {
		t.Fatalf("stopping: %v", err)
	}
}

func TestStreamFailures(t *testing.T) {
	c := catalog(t)
	for _, tc := range []struct {
		name  string
		after handlerFixture
		code  string
	}{
		{"empty event name", func(_ context.Context, _ map[string]any, emit emitFrame) (Reply, error) {
			_ = emit("", "item", map[string]any{})
			return Reply{Message: "finished", Data: map[string]any{"count": int64(1)}}, nil
		}, "INTERNAL_ERROR"},
		{"non-JSON output", func(context.Context, map[string]any, emitFrame) (Reply, error) {
			return Reply{Data: map[string]any{"unsupported": make(chan bool)}}, nil
		}, "INTERNAL_ERROR"},
		{"duplicate key in custom JSON", func(context.Context, map[string]any, emitFrame) (Reply, error) {
			return Reply{Data: map[string]any{"record": json.RawMessage(`{"x":1,"x":2}`)}}, nil
		}, "INTERNAL_ERROR"},
		{"panic", func(context.Context, map[string]any, emitFrame) (Reply, error) { panic("deliberate test") }, "INTERNAL_ERROR"},
		{"domain error", func(context.Context, map[string]any, emitFrame) (Reply, error) {
			return Reply{}, &CommandError{"TEST_FAILURE", "Operation failed"}
		}, "TEST_FAILURE"},
		{"oversized frame", func(_ context.Context, _ map[string]any, emit emitFrame) (Reply, error) {
			_ = emit("item", "item", map[string]any{"index": int64(1), "text": strings.Repeat("x", maxFrame)})
			return Reply{Message: "finished", Data: map[string]any{"count": int64(1)}}, nil
		}, "INTERNAL_ERROR"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			echo := func(ctx context.Context, p map[string]any, emit emitFrame) (Reply, error) {
				if err := emit("item", "item", map[string]any{"text": strings.Repeat("x", 100<<10), "index": int64(1)}); err != nil {
					return Reply{}, err
				}
				return tc.after(ctx, p, emit)
			}
			d, err := prepareTestDispatcher(c, nil, handlers(c, echo), context.Background())
			if err != nil {
				t.Fatal(err)
			}
			client := newClient(serve(t, d), c)
			var events []string
			err = client.Call(context.Background(), "echo", map[string]any{"text": "x"}, func(e Event) error { events = append(events, e.Type); return nil })
			var ce *CommandError
			if !errors.As(err, &ce) || ce.Code != tc.code || strings.Join(events, ",") != "event,result" {
				t.Fatalf("events %v, error %v", events, err)
			}
		})
	}
}

func TestClientRefusesIncompleteOrCorruptStreams(t *testing.T) {
	c := catalog(t)
	const item = `{"type":"event","event":"item","message":"first","data":{"index":1,"text":"first"}}` + "\n"
	const success = `{"type":"result","ok":true,"message":"finished","data":{"count":1}}`
	for _, tc := range []struct{ name, tail string }{
		{"EOF", ""},
		{"missing newline", success},
		{"malformed", "broken\n"},
		{"null", `{"type":"result","ok":true,"message":"finished","data":null}` + "\n"},
		{"extra field", `{"type":"result","ok":true,"message":"finished","error":null,"data":{"count":1}}` + "\n"},
		{"duplicate key", `{"type":"result","ok":false,"ok":true,"message":"finished","data":{"count":1}}` + "\n"},
		{"wrong message", `{"type":"result","ok":true,"message":1,"data":{"count":"1"}}` + "\n"},
		{"invalid UTF-8", "\xff\n"},
		{"frame too large", strings.Repeat(" ", maxFrame) + success + "\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := serve(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", mediaNDJSON)
				_, _ = io.WriteString(w, item+tc.tail)
			}))
			var seen []string
			err := newClient(path, c).Call(context.Background(), "echo", map[string]any{"text": "x"}, func(e Event) error { seen = append(seen, e.Type); return nil })
			if IsOffline(err) || !errors.Is(err, errNoResult) || strings.Join(seen, ",") != "event" {
				t.Fatalf("events %v error %v", seen, err)
			}
		})
	}
}

func TestStreamCancelledByOutputFailure(t *testing.T) {
	c := catalog(t)
	cancelled := make(chan struct{})
	echo := func(ctx context.Context, p map[string]any, emit emitFrame) (Reply, error) {
		defer close(cancelled)
		if err := emit("item", "item", map[string]any{"text": "first", "index": int64(1)}); err != nil {
			return Reply{}, err
		}
		<-ctx.Done()
		return Reply{}, ctx.Err()
	}
	d, err := prepareTestDispatcher(c, nil, handlers(c, echo), context.Background())
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	failed := errors.New("output closed")
	err = newClient(serve(t, d), c).Call(ctx, "echo", map[string]any{"text": "x"}, func(Event) error { return failed })
	if !errors.Is(err, failed) {
		t.Fatal(err)
	}
	select {
	case <-cancelled:
	case <-ctx.Done():
		t.Fatal("server kept handling a disconnected request")
	}
}

func TestRegistry(t *testing.T) {
	c := catalog(t)
	if _, err := prepareTestDispatcher(c, nil, map[string]wireHandler{}, context.Background()); err == nil {
		t.Fatal("missing handler accepted")
	}
	m := handlers(c, func(context.Context, map[string]any, emitFrame) (Reply, error) { return Reply{}, nil })
	m["start"] = m["echo"]
	if _, err := prepareTestDispatcher(c, nil, m, context.Background()); err == nil {
		t.Fatal("local handler accepted by remote registry")
	}
}

func TestSlowReaderReleasesHandler(t *testing.T) {
	c := catalog(t)
	released := make(chan error, 1)
	echo := func(ctx context.Context, _ map[string]any, emit emitFrame) (Reply, error) {
		p := map[string]any{"index": int64(1), "text": strings.Repeat("x", 100<<10)}
		for {
			if err := emit("item", "item", p); err != nil {
				released <- ctx.Err()
				return Reply{}, err
			}
		}
	}
	d, err := prepareTestDispatcher(c, nil, handlers(c, echo), context.Background())
	if err != nil {
		t.Fatal(err)
	}
	d.writeBudget = 100 * time.Millisecond
	conn, err := net.Dial("unix", serve(t, d))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	req, _ := http.NewRequest(http.MethodPost, "http://unix/command", strings.NewReader(fmt.Sprintf(`{"protocolVersion":%d,"command":"echo","params":{"text":"x"}}`, c.Version())))
	req.Header.Set("Content-Type", "application/json")
	if err := req.Write(conn); err != nil {
		t.Fatal(err)
	}
	// Keep the socket connected without draining it. Emit must cancel its
	// context on a write timeout even though the peer never closed the socket.
	select {
	case err := <-released:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("request context after write failure: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("slow reader kept handler alive")
	}
}

func TestWriteDeadlineDoesNotCoverHandlerPause(t *testing.T) {
	c := catalog(t)
	resume := make(chan struct{})
	echo := func(ctx context.Context, _ map[string]any, emit emitFrame) (Reply, error) {
		if err := emit("item", "item", map[string]any{"index": int64(1), "text": "first"}); err != nil {
			return Reply{}, err
		}
		select {
		case <-resume:
		case <-ctx.Done():
			return Reply{}, ctx.Err()
		}
		return Reply{Message: "finished", Data: map[string]any{"count": int64(1)}}, nil
	}
	d, err := prepareTestDispatcher(c, nil, handlers(c, echo), context.Background())
	if err != nil {
		t.Fatal(err)
	}
	d.writeBudget = 50 * time.Millisecond
	path := serve(t, d)
	err = newClient(path, c).Call(context.Background(), "echo", map[string]any{"text": "x"}, func(e Event) error {
		if e.Type == "event" {
			time.Sleep(3 * d.writeBudget)
			close(resume)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestTerminalDoesNotWaitForHTTPBodyEOF(t *testing.T) {
	c := catalog(t)
	path := serve(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", mediaNDJSON)
		io.WriteString(w, `{"type":"result","ok":true,"message":"finished","data":{"count":0}}`+"\n")
		if err := http.NewResponseController(w).Flush(); err == nil {
			<-r.Context().Done()
		}
	}))
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	err := newClient(path, c).Call(ctx, "echo", map[string]any{"text": "x"}, nil)
	if err != nil || ctx.Err() != nil {
		t.Fatalf("client waited past the terminal: %v", err)
	}
}

func TestClientRefusesUnexpectedHTTPResponses(t *testing.T) {
	c := catalog(t)
	for _, tc := range []struct {
		status      int
		media, body string
	}{
		{200, "text/plain", "ready"},
		{503, mediaNDJSON, `{"type":"result","ok":true,"message":"finished","data":{"count":0}}` + "\n"},
		{307, "text/html", "moved"},
	} {
		path := serve(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", tc.media)
			w.WriteHeader(tc.status)
			io.WriteString(w, tc.body)
		}))
		err := newClient(path, c).Call(context.Background(), "echo", map[string]any{"text": "x"}, func(Event) error {
			t.Error("rendered an invalid response")
			return nil
		})
		if !errors.Is(err, errNoResult) {
			t.Fatalf("HTTP %d: %v", tc.status, err)
		}
	}
}

func TestOrdinaryCancellationKeepsLifecycleRequestAlive(t *testing.T) {
	c := catalog(t)
	ordinary, stop := context.WithCancel(context.Background())
	defer stop()
	started := make(chan struct{})
	echo := func(ctx context.Context, _ map[string]any, _ emitFrame) (Reply, error) {
		close(started)
		<-ctx.Done()
		return Reply{}, ctx.Err()
	}
	m := handlers(c, echo)
	m["shutdown"] = handlerFixture(func(_ context.Context, _ map[string]any, _ emitFrame) (Reply, error) {
		stop()
		return Reply{Message: "Shutdown requested", Data: map[string]any{"state": "stopping", "instanceId": "test", "pid": int64(1)}}, nil
	}).run
	d, err := prepareTestDispatcher(c, nil, m, ordinary)
	if err != nil {
		t.Fatal(err)
	}
	client := newClient(serve(t, d), c)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	finished := make(chan error, 1)
	go func() { finished <- client.Call(ctx, "echo", map[string]any{"text": "x"}, nil) }()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("command did not start")
	}
	for range 2 {
		err := client.Call(ctx, "shutdown", map[string]any{}, nil)
		if err != nil {
			t.Fatalf("lifecycle request interrupted: %v", err)
		}
	}
	err = <-finished
	var ce *CommandError
	if !errors.As(err, &ce) || ce.Code != "CANCELLED" {
		t.Fatalf("ordinary command survived shutdown: %v", err)
	}
}

func TestOfflineOnlyForUnixConnectErrors(t *testing.T) {
	for _, tc := range []struct {
		op, network string
		cause       error
		want        bool
	}{
		{"dial", "unix", syscall.ENOENT, true},
		{"dial", "unix", syscall.ECONNREFUSED, true},
		{"dial", "unix", syscall.EACCES, false},
		{"dial", "tcp", syscall.ECONNREFUSED, false},
		{"read", "unix", syscall.ECONNREFUSED, false},
		{"dial", "unix", context.DeadlineExceeded, false},
	} {
		err := fmt.Errorf("connect: %w", &net.OpError{Op: tc.op, Net: tc.network, Err: tc.cause})
		if got := IsOffline(err); got != tc.want {
			t.Errorf("%v classified as offline=%t", err, got)
		}
	}
	c := catalog(t)
	missing := filepath.Join(t.TempDir(), "missing.sock")
	err := newClient(missing, c).Call(context.Background(), "echo", map[string]any{"text": "x"}, nil)
	if !IsOffline(err) {
		t.Fatalf("missing socket: %v", err)
	}
}

// gatedWriter makes the final frame's network write observable independently
// of handler completion. ResponseController still reaches the real Unix socket.
type gatedWriter struct {
	http.ResponseWriter
	entered chan struct{}
	release chan struct{}
}

func (w gatedWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }
func (w gatedWriter) Write(b []byte) (int, error) {
	close(w.entered)
	<-w.release
	return w.ResponseWriter.Write(b)
}

func TestDrainWaitsForFinalWriteAndSealsOnlyOrdinaryAdmission(t *testing.T) {
	c := catalog(t)
	answer := func(context.Context, map[string]any, emitFrame) (Reply, error) {
		return Reply{Message: "finished"}, nil
	}
	m := handlers(c, answer)
	m["status"] = handlerFixture(answer).run
	d, err := prepareTestDispatcher(c, nil, m, context.Background())
	if err != nil {
		t.Fatal(err)
	}
	entered, release := make(chan struct{}), make(chan struct{})
	var opened, request sync.Once
	unblock := func() { opened.Do(func() { close(release) }) }
	defer unblock()
	path := serve(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		request.Do(func() { w = gatedWriter{w, entered, release} })
		d.ServeHTTP(w, r)
	}))
	client := newClient(path, c)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	finished := make(chan error, 1)
	go func() { finished <- client.Call(ctx, "echo", map[string]any{"text": "x"}, nil) }()
	select {
	case <-entered:
	case <-ctx.Done():
		t.Fatal("terminal did not reach writer")
	}

	// An expired wait budget must return immediately while sealing admission.
	expired, end := context.WithCancel(ctx)
	end()
	if err := d.Drain(expired); !errors.Is(err, context.Canceled) {
		t.Fatalf("drained past a blocked write: %v", err)
	}
	err = client.Call(ctx, "echo", map[string]any{"text": "second"}, nil)
	var ce *CommandError
	if !errors.As(err, &ce) || ce.Code != "APPLICATION_STOPPING" {
		t.Fatalf("new ordinary admission: %v", err)
	}
	if err := client.Call(ctx, "status", map[string]any{}, func(e Event) error {
		if e.Data == nil || len(e.Data) != 0 || e.Message != "finished" {
			return fmt.Errorf("expected empty data object: %#v", e)
		}
		return nil
	}); err != nil {
		t.Fatalf("lifecycle request during drain: %v", err)
	}
	unblock()
	if err := <-finished; err != nil {
		t.Fatal(err)
	}
	if err := d.Drain(ctx); err != nil {
		t.Fatal(err)
	}
	if err := d.Drain(ctx); err != nil {
		t.Fatal(err)
	}
}
