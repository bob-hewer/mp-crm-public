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
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestTextAndMachineRenderPreserveStreamBoundaries(t *testing.T) {
	run := func(ctx context.Context, _ Request, out, diag io.Writer) error {
		fmt.Fprint(out, "part ")
		if _, err := out.Write([]byte{0xe2}); err != nil {
			return err
		}
		if _, err := out.Write([]byte{0x82, 0xac}); err != nil {
			return err
		}
		fmt.Fprint(diag, "warn\n\n")
		if err := Item(ctx, "", 1); err != nil {
			return err
		}
		if err := ItemData(ctx, nil); err != nil {
			return err
		}
		values := map[string]any{"n": 1}
		if err := SetResult(ctx, values); err != nil {
			return err
		}
		values["n"] = 2
		return nil
	}
	c := NewClient(serveUnix(t, NewHTTPServer(run, nil, nil)))
	var stdout, stderr bytes.Buffer
	if err := c.Call(t.Context(), testRequest("run"), Render(&stdout, &stderr, "text")); err != nil {
		t.Fatal(err)
	}
	if stdout.String() != "part €\nnull\n" || stderr.String() != "warn\n\n" {
		t.Fatalf("stdout %q, stderr %q", &stdout, &stderr)
	}
	stdout.Reset()
	stderr.Reset()
	if err := c.Call(t.Context(), testRequest("run"), Render(&stdout, &stderr, "ndjson")); err != nil {
		t.Fatal(err)
	}
	var types []string
	for _, line := range strings.Split(strings.TrimSpace(stdout.String()), "\n") {
		f, err := decodeFrame([]byte(line))
		if err != nil {
			t.Fatal(err)
		}
		types = append(types, f.Type)
		if f.Type == "result" && f.Data.(map[string]any)["n"] != json.Number("1") {
			t.Fatal("result data was not snapshotted")
		}
	}
	if !reflect.DeepEqual(types, []string{"output", "output", "output", "item", "item", "result"}) || stderr.Len() != 0 {
		t.Fatal(types, &stderr)
	}
}

func TestDisconnectedRendererCancelsExecution(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	stopped := make(chan struct{})
	run := func(ctx context.Context, _ Request, out, _ io.Writer) error {
		defer close(stopped)
		io.WriteString(out, "first")
		<-ctx.Done()
		return ctx.Err()
	}
	c := NewClient(serveUnix(t, NewHTTPServer(run, nil, nil)))
	fail := errors.New("output closed")
	err := c.Call(ctx, testRequest("run"), func(Frame) error { return fail })
	if !errors.Is(err, fail) {
		t.Fatal(err)
	}
	select {
	case <-stopped:
	case <-ctx.Done():
		t.Fatal("handler continued after client left")
	}
}

func TestTerminalDoesNotWaitForHTTPBodyEOF(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	s := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", mediaNDJSON)
		io.WriteString(w, `{"type":"result","exitCode":0}`+"\n")
		if err := http.NewResponseController(w).Flush(); err == nil {
			<-r.Context().Done()
		}
	})}
	err := NewClient(serveUnix(t, s)).Call(ctx, testRequest("run"), nil)
	if err != nil || ctx.Err() != nil {
		t.Fatal("waited past terminal", err)
	}
}

func TestSlowReaderReleasesCommand(t *testing.T) {
	stopped := make(chan error, 1)
	run := func(ctx context.Context, _ Request, out, _ io.Writer) error {
		b := bytes.Repeat([]byte("x"), 100<<10)
		for {
			if _, err := out.Write(b); err != nil {
				stopped <- ctx.Err()
				return err
			}
		}
	}
	s := NewHTTPServer(run, nil, nil)
	s.Handler.(*commandHTTP).limits.write = 100 * time.Millisecond
	conn, err := net.Dial("unix", serveUnix(t, s))
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	b, _ := json.Marshal(testRequest("run"))
	r, _ := http.NewRequest("POST", "http://unix/command", bytes.NewReader(b))
	r.Header.Set("Content-Type", "application/json")
	if err = r.Write(conn); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-stopped:
		if !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
	case <-time.After(4 * time.Second):
		t.Fatal("slow client kept command alive")
	}
}

func TestIdleWriterRenewsDeadline(t *testing.T) {
	resume := make(chan struct{})
	run := func(ctx context.Context, _ Request, out, _ io.Writer) error {
		io.WriteString(out, "first")
		select {
		case <-resume:
		case <-ctx.Done():
			return ctx.Err()
		}
		return nil
	}
	s := NewHTTPServer(run, nil, nil)
	s.Handler.(*commandHTTP).limits.write = 50 * time.Millisecond
	c := NewClient(serveUnix(t, s))
	if err := c.Call(t.Context(), testRequest("run"), func(f Frame) error {
		if f.Type == "output" {
			time.Sleep(150 * time.Millisecond)
			close(resume)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
}

type shortWriter struct{}

func (shortWriter) Write(p []byte) (int, error) { return len(p) - 1, nil }

func TestShortRenderingWritesFail(t *testing.T) {
	for _, test := range []struct {
		mode string
		f    Frame
	}{
		{"ndjson", Frame{Type: "result"}},
		{"text", Frame{Type: "output", Stream: "stderr", Text: "test"}},
		{"text", Frame{Type: "item", Text: "x"}},
		{"text", Frame{Type: "item", Data: 123}},
	} {
		if err := Render(shortWriter{}, shortWriter{}, test.mode)(test.f); !errors.Is(err, io.ErrShortWrite) {
			t.Fatal(test, err)
		}
	}
}

func TestLegacyAndNonProtocolResponses(t *testing.T) {
	for _, test := range []struct {
		status      int
		media, body string
		legacy      bool
	}{
		{400, mediaNDJSON, `{"type":"result","ok":false,"error":{"code":"INVALID_REQUEST","message":"old format"}}` + "\n", true},
		{400, mediaNDJSON, `{"type":"result","ok":false}` + "\n", false},
		{503, mediaNDJSON, `{"type":"result","exitCode":0}` + "\n", false},
		{200, "text/plain", "ready", false},
	} {
		s := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", test.media)
			w.WriteHeader(test.status)
			io.WriteString(w, test.body)
		})}
		err := NewClient(serveUnix(t, s)).Call(t.Context(), testRequest("status"), func(Frame) error { t.Error("rendered an invalid response"); return nil })
		var fault *CommandError
		if test.legacy {
			if !errors.As(err, &fault) || fault.Code != "PROTOCOL_MISMATCH" {
				t.Fatal(err)
			}
		} else if !errors.Is(err, errNoResult) {
			t.Fatal(err)
		}
	}
}

func TestHeadersFlushedBeforeCommandCompletes(t *testing.T) {
	release := make(chan struct{})
	defer close(release)
	run := func(ctx context.Context, _ Request, _, _ io.Writer) error {
		select {
		case <-release:
		case <-ctx.Done():
		}
		return nil
	}
	c := NewClient(serveUnix(t, NewHTTPServer(run, nil, nil)))
	body, _ := json.Marshal(testRequest("status"))
	req, _ := http.NewRequestWithContext(t.Context(), "POST", "http://unix/command", bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.http.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatal(resp.Status)
	}
}
