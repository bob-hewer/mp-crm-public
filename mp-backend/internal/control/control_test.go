package control

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"mpcrm/internal/protocol"
	"mpcrm/resources"
)

func catalog(t *testing.T) *protocol.Catalog {
	t.Helper()
	c, err := protocol.Load(resources.Protocol())
	if err != nil {
		t.Fatal(err)
	}
	return c
}

func handlers(c *protocol.Catalog, echo Handler) map[string]Handler {
	m := make(map[string]Handler)
	for _, name := range c.Names() {
		cmd, _ := c.Command(name)
		if cmd.Execution == "remote" {
			m[name] = func(context.Context, map[string]any, Emit) (map[string]any, error) {
				return nil, errors.New("unexpected command")
			}
		}
	}
	m["echo"] = echo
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
	s := NewServer(h)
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
	echo := func(ctx context.Context, p map[string]any, emit Emit) (map[string]any, error) {
		if p["count"] != int64(3) {
			return nil, errors.New("missing server default")
		}
		if err := emit("item", map[string]any{"index": int64(1), "text": p["text"]}); err != nil {
			return nil, err
		}
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-release:
			return map[string]any{"count": int64(1)}, nil
		}
	}
	d, err := NewDispatcher(c, handlers(c, echo), context.Background())
	if err != nil {
		t.Fatal(err)
	}
	client := NewClient(serve(t, d), c)
	var wg sync.WaitGroup
	for _, msg := range []string{"a {name} \"quote\"\nпуть\\to", strings.Repeat("x", 50000)} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			var types []string
			err := client.Call(ctx, "echo", map[string]any{"text": msg}, func(e Event) error {
				types = append(types, e.Type)
				if e.Type == "event" {
					if e.Data["text"] != msg || e.Event != "item" {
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
	echo := func(context.Context, map[string]any, Emit) (map[string]any, error) {
		t.Error("rejected request ran handler")
		return nil, nil
	}
	d, err := NewDispatcher(c, handlers(c, echo), ordinary)
	if err != nil {
		t.Fatal(err)
	}
	client := NewClient(serve(t, d), c)
	const valid = `{"protocolVersion":1,"command":"echo","params":{"text":"x"}}`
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
		{strings.Replace(valid, `:1,`, `:2,`, 1), "POST", "application/json", 409, "PROTOCOL_MISMATCH"},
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
		after Handler
		code  string
	}{
		{"unknown event", func(_ context.Context, _ Params, emit Emit) (Params, error) {
			_ = emit("other", Params{})
			return Params{"count": int64(1)}, nil
		}, "INTERNAL_ERROR"},
		{"invalid output", func(context.Context, Params, Emit) (Params, error) { return Params{"count": false}, nil }, "INTERNAL_ERROR"},
		{"panic", func(context.Context, Params, Emit) (Params, error) { panic("deliberate test") }, "INTERNAL_ERROR"},
		{"domain error", func(context.Context, Params, Emit) (Params, error) {
			return nil, &CommandError{"TEST_FAILURE", "Operation failed"}
		}, "TEST_FAILURE"},
		{"oversized frame", func(_ context.Context, _ Params, emit Emit) (Params, error) {
			_ = emit("item", Params{"index": int64(1), "text": strings.Repeat("x", maxFrame)})
			return Params{"count": int64(1)}, nil
		}, "INTERNAL_ERROR"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			echo := func(ctx context.Context, p Params, emit Emit) (Params, error) {
				if err := emit("item", Params{"text": strings.Repeat("x", 100<<10), "index": int64(1)}); err != nil {
					return nil, err
				}
				return tc.after(ctx, p, emit)
			}
			d, err := NewDispatcher(c, handlers(c, echo), context.Background())
			if err != nil {
				t.Fatal(err)
			}
			client := NewClient(serve(t, d), c)
			var events []string
			err = client.Call(context.Background(), "echo", Params{"text": "x"}, func(e Event) error { events = append(events, e.Type); return nil })
			var ce *CommandError
			if !errors.As(err, &ce) || ce.Code != tc.code || strings.Join(events, ",") != "event,result" {
				t.Fatalf("events %v, error %v", events, err)
			}
		})
	}
}

func TestClientRefusesIncompleteOrCorruptStreams(t *testing.T) {
	c := catalog(t)
	const item = `{"type":"event","event":"item","data":{"index":1,"text":"first"}}` + "\n"
	const success = `{"type":"result","ok":true,"data":{"count":1}}`
	for _, tc := range []struct{ name, tail string }{
		{"EOF", ""},
		{"missing newline", success},
		{"malformed", "broken\n"},
		{"null", `{"type":"result","ok":true,"data":null}` + "\n"},
		{"extra field", `{"type":"result","ok":true,"error":null,"data":{"count":1}}` + "\n"},
		{"duplicate key", `{"type":"result","ok":false,"ok":true,"data":{"count":1}}` + "\n"},
		{"wrong result", `{"type":"result","ok":true,"data":{"count":"1"}}` + "\n"},
		{"invalid UTF-8", "\xff\n"},
		{"frame too large", strings.Repeat(" ", maxFrame) + success + "\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := serve(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", mediaNDJSON)
				_, _ = io.WriteString(w, item+tc.tail)
			}))
			var seen []string
			err := NewClient(path, c).Call(context.Background(), "echo", Params{"text": "x"}, func(e Event) error { seen = append(seen, e.Type); return nil })
			if !errors.Is(err, errNoResult) || strings.Join(seen, ",") != "event" {
				t.Fatalf("events %v error %v", seen, err)
			}
		})
	}
}

func TestStreamCancelledByOutputFailure(t *testing.T) {
	c := catalog(t)
	cancelled := make(chan struct{})
	echo := func(ctx context.Context, p Params, emit Emit) (Params, error) {
		defer close(cancelled)
		if err := emit("item", Params{"text": "first", "index": int64(1)}); err != nil {
			return nil, err
		}
		<-ctx.Done()
		return nil, ctx.Err()
	}
	d, err := NewDispatcher(c, handlers(c, echo), context.Background())
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	failed := errors.New("output closed")
	err = NewClient(serve(t, d), c).Call(ctx, "echo", Params{"text": "x"}, func(Event) error { return failed })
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
	if _, err := NewDispatcher(c, map[string]Handler{}, context.Background()); err == nil {
		t.Fatal("missing handler accepted")
	}
	m := handlers(c, func(context.Context, Params, Emit) (Params, error) { return nil, nil })
	m["start"] = m["echo"]
	if _, err := NewDispatcher(c, m, context.Background()); err == nil {
		t.Fatal("local handler accepted by remote registry")
	}
}

func TestSlowReaderReleasesHandler(t *testing.T) {
	c := catalog(t)
	released := make(chan error, 1)
	echo := func(ctx context.Context, _ Params, emit Emit) (Params, error) {
		p := Params{"index": int64(1), "text": strings.Repeat("x", 100<<10)}
		for {
			if err := emit("item", p); err != nil {
				released <- ctx.Err()
				return nil, err
			}
		}
	}
	d, err := NewDispatcher(c, handlers(c, echo), context.Background())
	if err != nil {
		t.Fatal(err)
	}
	d.writeBudget = 100 * time.Millisecond
	conn, err := net.Dial("unix", serve(t, d))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	req, _ := http.NewRequest(http.MethodPost, "http://unix/command", strings.NewReader(`{"protocolVersion":1,"command":"echo","params":{"text":"x"}}`))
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
	echo := func(ctx context.Context, _ Params, emit Emit) (Params, error) {
		if err := emit("item", Params{"index": int64(1), "text": "first"}); err != nil {
			return nil, err
		}
		select {
		case <-resume:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		return Params{"count": int64(1)}, nil
	}
	d, err := NewDispatcher(c, handlers(c, echo), context.Background())
	if err != nil {
		t.Fatal(err)
	}
	d.writeBudget = 50 * time.Millisecond
	path := serve(t, d)
	err = NewClient(path, c).Call(context.Background(), "echo", Params{"text": "x"}, func(e Event) error {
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
		io.WriteString(w, `{"type":"result","ok":true,"data":{"count":0}}`+"\n")
		if err := http.NewResponseController(w).Flush(); err == nil {
			<-r.Context().Done()
		}
	}))
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	err := NewClient(path, c).Call(ctx, "echo", Params{"text": "x"}, nil)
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
		{503, mediaNDJSON, `{"type":"result","ok":true,"data":{"count":0}}` + "\n"},
		{307, "text/html", "moved"},
	} {
		path := serve(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", tc.media)
			w.WriteHeader(tc.status)
			io.WriteString(w, tc.body)
		}))
		err := NewClient(path, c).Call(context.Background(), "echo", Params{"text": "x"}, func(Event) error {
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
	echo := func(ctx context.Context, _ Params, _ Emit) (Params, error) {
		close(started)
		<-ctx.Done()
		return nil, ctx.Err()
	}
	m := handlers(c, echo)
	m["shutdown"] = func(_ context.Context, _ Params, _ Emit) (Params, error) {
		stop()
		return Params{"state": "stopping", "instanceId": "test", "pid": int64(1)}, nil
	}
	d, err := NewDispatcher(c, m, ordinary)
	if err != nil {
		t.Fatal(err)
	}
	client := NewClient(serve(t, d), c)
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	finished := make(chan error, 1)
	go func() { finished <- client.Call(ctx, "echo", Params{"text": "x"}, nil) }()
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("command did not start")
	}
	for range 2 {
		err := client.Call(ctx, "shutdown", Params{}, nil)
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
