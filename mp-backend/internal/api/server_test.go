package api_test

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"testing"
	"time"

	"mpcrm/internal/api"
)

func listen(t *testing.T, web, public http.Handler) *api.Server {
	t.Helper()
	s, err := api.Listen("127.0.0.1:0", web, public)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		if err := s.Shutdown(ctx); err != nil {
			t.Error(err)
		}
	})
	return s
}

func TestNamespacesReceiveOnlyTheirRelativePaths(t *testing.T) {
	probe := func(name string) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			fmt.Fprintf(w, "%s %s %s %s", name, r.Method, r.URL.EscapedPath(), r.URL.RawQuery)
		})
	}
	s := listen(t, probe("web"), probe("public"))
	client := &http.Client{Timeout: 2 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	defer client.CloseIdleConnections()

	for _, tc := range []struct{ path, want string }{
		{"/api/web", "web POST / "},
		{"/api/web/", "web POST / "},
		{"/api/v1", "public POST / "},
		{"/api/v1/", "public POST / "},
		{"/api/web/records/a%3Ab?view=a%2Fb", "web POST /records/a%3Ab view=a%2Fb"},
		{"/api/v1/records/sub/", "public POST /records/sub/ "},
	} {
		t.Run(tc.path, func(t *testing.T) {
			res, err := client.Post("http://"+s.Addr().String()+tc.path, "text/plain", nil)
			if err != nil {
				t.Fatal(err)
			}
			defer res.Body.Close()
			body, err := io.ReadAll(res.Body)
			if err != nil || res.StatusCode != 200 || string(body) != tc.want {
				t.Errorf("got %s, body %q, read error %v; want %q", res.Status, body, err, tc.want)
			}
		})
	}

	for _, path := range []string{
		"/", "/health", "/healthz", "/command", "/api", "/api/", "/api/other", "/api/v10", "/api/webapp",
		"/api//web", "/api/web//records", "/api/v1/./records", "/api/web/%2e%2e/v1", "/api/web%2Frecords",
		"/api/v1/a%5Cb", "/api/web/a%00b", "/api/%77eb/records",
	} {
		t.Run(path, func(t *testing.T) {
			res, err := client.Post("http://"+s.Addr().String()+path, "text/plain", nil)
			if err != nil {
				t.Fatal(err)
			}
			defer res.Body.Close()
			body, err := io.ReadAll(res.Body)
			if err != nil || res.StatusCode != 404 || string(body) != "404 page not found\n" || res.Header.Get("Location") != "" {
				t.Errorf("got %s, body %q, location %q, read error %v", res.Status, body, res.Header.Get("Location"), err)
			}
		})
	}
}

func TestListenRequiresBothHandlers(t *testing.T) {
	for _, tc := range []struct{ web, public http.Handler }{
		{nil, http.NotFoundHandler()}, {http.NotFoundHandler(), nil},
	} {
		if s, err := api.Listen("127.0.0.1:0", tc.web, tc.public); err == nil {
			s.Shutdown(t.Context())
			t.Fatal("expected an error for an unconfigured handler")
		}
	}
}

func TestListenClaimsPortUntilShutdown(t *testing.T) {
	s := listen(t, http.NotFoundHandler(), http.NotFoundHandler())
	addr := s.Addr().String()
	if other, err := api.Listen(addr, http.NotFoundHandler(), http.NotFoundHandler()); err == nil {
		other.Shutdown(t.Context())
		t.Fatal("second server acquired the same address")
	}
	if err := s.Shutdown(t.Context()); err != nil {
		t.Fatal(err)
	}
	select {
	case <-s.Done():
		if err := s.Err(); err != nil {
			t.Fatalf("normal shutdown reported an error: %v", err)
		}
	default:
		t.Fatal("server still running after shutdown")
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	ln.Close()
}

func TestShutdownDeadlineClosesUnfinishedConnection(t *testing.T) {
	s := listen(t, http.NotFoundHandler(), http.NotFoundHandler())
	conn, err := net.DialTimeout("tcp", s.Addr().String(), time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if _, err := io.WriteString(conn, "GET / HTTP/1.1\r\nHost: localhost\r\n"); err != nil {
		t.Fatal(err)
	}
	// A second connection completes a request after the first has been accepted.
	client := &http.Client{Timeout: time.Second}
	defer client.CloseIdleConnections()
	res, err := client.Get("http://" + s.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()

	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Millisecond)
	defer cancel()
	if err := s.Shutdown(ctx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("shutdown returned %v", err)
	}
	if err := conn.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	if _, err := bufio.NewReader(conn).ReadByte(); !errors.Is(err, io.EOF) {
		t.Fatalf("expected the server to close the unfinished connection, got %v", err)
	}
}
