package redis

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	goredis "github.com/redis/go-redis/v9"
	"github.com/spf13/cobra"
	"mpcrm/internal/cli"
	"mpcrm/internal/config"
)

func TestClientStatusForwardsOnlyValidArguments(t *testing.T) {
	called := 0
	actions := ClientCommands(func(c *cobra.Command) error {
		called++
		if c.CommandPath() != "redis status" {
			t.Errorf("path = %q", c.CommandPath())
		}
		return nil
	})
	for _, test := range []struct {
		args    []string
		wantErr bool
	}{{[]string{"status"}, false}, {[]string{"status", "extra"}, true}, {[]string{"status", "--help"}, false}} {
		cmd := actions.Commands()
		cmd.SetArgs(test.args)
		cmd.SetOut(&bytes.Buffer{})
		cmd.SetErr(&bytes.Buffer{})
		if err := cmd.ExecuteContext(t.Context()); (err != nil) != test.wantErr {
			t.Errorf("args %v: %v", test.args, err)
		}
	}
	if called != 1 {
		t.Errorf("forward calls = %d, want 1", called)
	}
}

func TestOpenRequiresAuthenticatedPing(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	// A TCP handshake alone is insufficient. The peer sends no protocol response.
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			_ = conn.Close()
		}
	}()
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	svc, err := Open(ctx, config.RedisConfig{Host: "127.0.0.1", Port: listener.Addr().(*net.TCPAddr).Port, Password: "test password secret"})
	if svc != nil {
		_ = svc.Close()
		t.Fatal("Open accepted an unusable connection")
	}
	var ce *cli.CommandError
	if !errors.As(err, &ce) || ce.Code != "REDIS_UNAVAILABLE" || ce.Message != "Redis is unavailable." {
		t.Fatalf("expected sanitized availability error, got %v", err)
	}
}

func TestStatusProbesTheConnectionEachTime(t *testing.T) {
	ctx := t.Context()
	upstream := &probe{t: t, err: errors.New("upstream password secret")}
	s := &Service{client: upstream}
	for range 2 {
		cmd := s.Commands()
		cmd.SetOut(&bytes.Buffer{})
		cmd.SetErr(&bytes.Buffer{})
		cmd.SetArgs([]string{"status"})
		err := cmd.ExecuteContext(ctx)
		var ce *cli.CommandError
		if !errors.As(err, &ce) || ce.Code != "REDIS_UNAVAILABLE" || ce.Message != "Redis is unavailable." {
			t.Errorf("status error = %v", err)
		}
	}
	if upstream.calls != 2 {
		t.Errorf("status ran %d probes, want 2", upstream.calls)
	}
}

type probe struct {
	t     *testing.T
	calls int
	err   error
}

func (p *probe) Ping(ctx context.Context) *goredis.StatusCmd {
	p.calls++
	if deadline, ok := ctx.Deadline(); !ok || time.Until(deadline) > probeTimeout {
		p.t.Error("unbounded status probe")
	}
	return goredis.NewStatusResult("PONG", p.err)
}
func (*probe) Close() error { return nil }

// Exercise the command inside the CLI response stream so both representations
// are verified: the human-readable output and the machine-readable result.
func TestStatusResponse(t *testing.T) {
	s := &Service{client: &probe{t: t}}
	execute := func(ctx context.Context, req cli.Request, out, diag io.Writer) error {
		cmd := s.Commands()
		cmd.SetOut(out)
		cmd.SetErr(diag)
		cmd.SetArgs(req.Args)
		return cmd.ExecuteContext(ctx)
	}
	server := httptest.NewServer(cli.NewHTTPServer(execute, nil, nil).Handler)
	defer server.Close()
	payload := fmt.Sprintf(`{"version":%d,"args":["status"],"cwd":"/"}`, cli.Version)
	resp, err := http.Post(server.URL+"/command", "application/json", strings.NewReader(payload))
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var out, result cli.Frame
	d := json.NewDecoder(resp.Body)
	if err := d.Decode(&out); err != nil {
		t.Fatal(err)
	}
	if out.Type != "output" || out.Stream != "stdout" || out.Text != "Redis is connected.\n" {
		t.Errorf("output: %#v", out)
	}
	if err := d.Decode(&result); err != nil {
		t.Fatal(err)
	}
	data, ok := result.Data.(map[string]any)
	if result.Type != "result" || result.ExitCode != 0 || result.Error != nil || !ok || data["connected"] != true {
		t.Errorf("result: %#v", result)
	}
	if err := d.Decode(&out); !errors.Is(err, io.EOF) {
		t.Errorf("unexpected trailing data: %v", err)
	}
}
