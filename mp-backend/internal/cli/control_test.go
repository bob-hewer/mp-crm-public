package cli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

func serveUnix(t *testing.T, s *http.Server) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "mpcrm-wire-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	path := filepath.Join(dir, "control.sock")
	ln, err := net.Listen("unix", path)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- s.Serve(ln) }()
	t.Cleanup(func() { s.Close(); <-done })
	return path
}

func testRequest(args ...string) Request {
	return Request{Version: Version, Args: args, Cwd: "/work tree/путь"}
}

func TestUnixStreamingIsRequestScoped(t *testing.T) {
	observed := make(chan struct{}, 2)
	release := make(chan struct{})
	ctx, cancel := context.WithTimeout(t.Context(), 4*time.Second)
	defer cancel()
	base := []string{"worker", "start", "--tag", "a", "--tag", "b", "--"}
	run := func(ctx context.Context, r Request, out, diag io.Writer) error {
		if !reflect.DeepEqual(r.Args[:len(base)], base) || WorkingDir(ctx) != r.Cwd {
			return errors.New("request lost its flags or directory")
		}
		text := r.Args[len(base)]
		fmt.Fprint(out, text)
		fmt.Fprint(diag, "warning\n\n")
		if err := Item(ctx, text, map[string]any{"arg": text}); err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-release:
		}
		return SetResult(ctx, map[string]any{"cwd": WorkingDir(ctx)})
	}
	client := NewClient(serveUnix(t, NewHTTPServer(run, nil, nil)))
	var wg sync.WaitGroup
	for _, text := range []string{"--заметка \"{x}\"\n\\path", " z "} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			req := testRequest(append(append([]string{}, base...), text)...)
			req.Cwd = "/tmp/" + text
			var received []Frame
			err := client.Call(ctx, req, func(f Frame) error {
				received = append(received, f)
				if f.Type == "item" {
					observed <- struct{}{}
				}
				return nil
			})
			if err != nil {
				t.Error(err)
				return
			}
			if len(received) != 4 || received[0].Stream != "stdout" || received[0].Text != text || received[1].Stream != "stderr" || received[1].Text != "warning\n\n" || received[2].Data.(map[string]any)["arg"] != text || received[3].Data.(map[string]any)["cwd"] != req.Cwd {
				t.Errorf("mixed or incomplete stream: %#v", received)
			}
		}()
	}
	for range 2 {
		select {
		case <-observed:
		case <-ctx.Done():
			t.Fatal("item did not arrive before completion")
		}
	}
	close(release)
	wg.Wait()
}

func TestHTTPEnvelopeRejection(t *testing.T) {
	s := NewHTTPServer(func(context.Context, Request, io.Writer, io.Writer) error {
		t.Error("unexpected execution")
		return nil
	},
		func(ctx context.Context, _ Request) (context.Context, func(), error) {
			return ctx, nil, &CommandError{"APPLICATION_STOPPING", "Stopping", 1}
		}, nil)
	c := NewClient(serveUnix(t, s))
	raw := fmt.Sprintf(`{"version":%d,"args":["status"],"cwd":"/"}`, Version)
	for _, tc := range []struct {
		body, method, media string
		status              int
		code                string
	}{
		{raw, "POST", "application/json", 503, "APPLICATION_STOPPING"},
		{raw, "GET", "application/json", 405, "INVALID_REQUEST"},
		{raw, "POST", "text/plain", 415, "INVALID_REQUEST"},
		{raw + raw, "POST", "application/json", 400, "INVALID_REQUEST"},
		{strings.Replace(raw, `"cwd":"/"`, `"cwd":"/","cwd":"/"`, 1), "POST", "application/json", 400, "INVALID_REQUEST"},
		{strings.Replace(raw, `"cwd":"/"`, `"cwd":"relative"`, 1), "POST", "application/json", 400, "INVALID_REQUEST"},
		{strings.Replace(raw, `"cwd":"/"`, `"cwd":"/","extra":1`, 1), "POST", "application/json", 400, "INVALID_REQUEST"},
		{strings.Replace(raw, `"status"`, "\xff", 1), "POST", "application/json", 400, "INVALID_REQUEST"},
		{strings.Replace(raw, `["status"]`, `[null]`, 1), "POST", "application/json", 400, "INVALID_REQUEST"},
		{`{"protocolVersion":2,"command":"status","params":false}`, "POST", "application/json", 409, "PROTOCOL_MISMATCH"},
		{`{"version":2}`, "POST", "application/json", 409, "PROTOCOL_MISMATCH"},
		{strings.Repeat(" ", 65<<10), "POST", "application/json", 413, "REQUEST_TOO_LARGE"},
	} {
		req, _ := http.NewRequest(tc.method, "http://unix/command", strings.NewReader(tc.body))
		req.Header.Set("Content-Type", tc.media)
		resp, err := c.http.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		raw, err := io.ReadAll(resp.Body)
		resp.Body.Close()
		if err != nil {
			t.Fatal(err)
		}
		f, err := decodeFrame(raw)
		if resp.StatusCode != tc.status || err != nil || f.Error == nil || f.Error.Code != tc.code || bytes.Count(raw, []byte("\n")) != 1 {
			t.Errorf("got HTTP %d %q, want %d %s", resp.StatusCode, raw, tc.status, tc.code)
		}
		if tc.status == 405 && resp.Header.Get("Allow") != "POST" {
			t.Error("missing Allow")
		}
	}
}

func TestCommandFailureAfterOutput(t *testing.T) {
	for _, tc := range []struct {
		name   string
		run    executeFunc
		code   string
		status int
	}{
		{"domain", func(context.Context, Request, io.Writer, io.Writer) error {
			return &CommandError{"BUSY", "Already working", 17}
		}, "BUSY", 17},
		{"unexpected", func(context.Context, Request, io.Writer, io.Writer) error { return errors.New("private details") }, "INTERNAL_ERROR", 1},
		{"panic", func(context.Context, Request, io.Writer, io.Writer) error { panic("private details") }, "INTERNAL_ERROR", 1},
		{"ignored item error", func(ctx context.Context, _ Request, _, _ io.Writer) error {
			_ = ItemData(ctx, make(chan int))
			return nil
		}, "INTERNAL_ERROR", 1},
		{"overlarge item", func(ctx context.Context, _ Request, _, _ io.Writer) error {
			_ = Item(ctx, "", strings.Repeat("x", maxFrame))
			return nil
		}, "INTERNAL_ERROR", 1},
		{"invalid final JSON", func(ctx context.Context, _ Request, _, _ io.Writer) error {
			return SetResult(ctx, json.RawMessage(`{"x":1,"x":2}`))
		}, "INTERNAL_ERROR", 1},
		{"invalid UTF-8", func(_ context.Context, _ Request, out, _ io.Writer) error { _, _ = out.Write([]byte{0xff}); return nil }, "INTERNAL_ERROR", 1},
		{"incomplete UTF-8", func(_ context.Context, _ Request, out, _ io.Writer) error { _, _ = out.Write([]byte{0xe2}); return nil }, "INTERNAL_ERROR", 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			run := func(ctx context.Context, r Request, out, diag io.Writer) error {
				io.WriteString(out, "first")
				return tc.run(ctx, r, out, diag)
			}
			c := NewClient(serveUnix(t, NewHTTPServer(run, nil, log.New(io.Discard, "", 0))))
			var types []string
			err := c.Call(t.Context(), testRequest("run"), func(f Frame) error { types = append(types, f.Type); return nil })
			var ce *CommandError
			if !errors.As(err, &ce) || ce.Code != tc.code || ExitCode(err) != tc.status || strings.Join(types, ",") != "output,result" || strings.Contains(ce.Message, "private") {
				t.Fatalf("types %v, error %v", types, err)
			}
		})
	}
}

func TestClientRefusesMalformedOrIncompleteStreams(t *testing.T) {
	const first = `{"type":"output","stream":"stdout","text":"first"}` + "\n"
	const success = `{"type":"result","exitCode":0}`
	for _, tail := range []string{"", success, "broken\n", "\xff\n", strings.Repeat(" ", maxFrame) + success + "\n",
		`{"type":"result","exitCode":0,"error":null}` + "\n", `{"type":"result","exitCode":900}` + "\n", `{"type":"result","exitCode":2}` + "\n", `{"type":"result","exitCode":1,"error":{"code":"X","message":"x","extra":true}}` + "\n",
		`{"type":"output","stream":"stdin","text":"bad"}` + "\n", `{"type":"item","data":0,"data":1}` + "\n", `{"type":"item","data":1,"text":null}` + "\n",
	} {
		s := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", mediaNDJSON)
			io.WriteString(w, first+tail)
		})}
		var seen []string
		err := NewClient(serveUnix(t, s)).Call(t.Context(), testRequest("run"), func(f Frame) error { seen = append(seen, f.Type); return nil })
		if !errors.Is(err, errNoResult) || IsOffline(err) || strings.Join(seen, ",") != "output" {
			t.Fatalf("partial %v, err %v", seen, err)
		}
	}
}

func TestUnixConnectOnlyIsOffline(t *testing.T) {
	for _, tc := range []struct {
		op, network string
		err         error
		want        bool
	}{
		{"dial", "unix", syscall.ENOENT, true}, {"dial", "unix", syscall.ECONNREFUSED, true}, {"read", "unix", syscall.ECONNREFUSED, false}, {"dial", "unix", syscall.EACCES, false}, {"dial", "tcp", syscall.ECONNREFUSED, false},
	} {
		e := &net.OpError{Op: tc.op, Net: tc.network, Err: tc.err}
		if IsOffline(e) != tc.want {
			t.Error(e)
		}
	}
}
