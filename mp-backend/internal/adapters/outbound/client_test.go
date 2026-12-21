package outbound

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/workflows"
)

func TestWorkflowDirectTransport(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" || r.Header.Get("X-MP-Signature") != "" || r.Header.Get("Idempotency-Key") != "request:1" || r.Header.Get("X-Workflow-Trace") != "ok" {
			t.Error("wrong request headers")
		}
		switch r.URL.Path {
		case "/go":
			if r.Header.Get("X-MP-Retry-Count") != "0" {
				t.Error("missing initial retry count")
			}
			data, _ := io.ReadAll(r.Body)
			if r.Method != "PUT" || string(data) != `{"test":true}` {
				t.Error("wrong request payload")
			}
			w.Header().Set("Content-Type", "application/problem+json; charset=UTF-8")
			w.WriteHeader(409)
			_, _ = io.WriteString(w, `{"reason":"duplicate"}`)
		case "/raw":
			if r.Header.Get("X-MP-Retry-Count") != "" {
				t.Error("workflow used a webhook header")
			}
			data, _ := io.ReadAll(r.Body)
			if string(data) != "  Order #45: {{literal}}\n" || r.Header.Get("Content-Type") != "text/plain; charset=utf-8" {
				t.Errorf("raw body %q, type %q", data, r.Header.Get("Content-Type"))
			}
			w.WriteHeader(204)
		case "/again":
			if r.Header.Get("X-MP-Retry-Count") != "1" {
				t.Error("missing retry count")
			}
			w.Header().Set("Location", "/go")
			w.WriteHeader(302)
			_, _ = io.WriteString(w, "redirected")
		case "/too-big":
			_, _ = io.WriteString(w, strings.Repeat("x", workflows.MaxRequestBytes+1))
		case "/quota":
			w.Header().Set("Retry-After", "75")
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(429)
			_, _ = io.WriteString(w, "!")
		case "/bad":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, "!")
		default:
			t.Error("unexpected route")
		}
	}))
	defer server.Close()
	client := NewClient()
	tr := client.http.Transport.(*http.Transport)
	defer tr.CloseIdleConnections()
	tr.TLSClientConfig = server.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
	tr.TLSClientConfig.ServerName = "example.com"
	tr.DialContext = func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, server.Listener.Addr().String())
	}
	const origin = "https://receiver.example.test"
	p := workflows.HTTPPayload{Origin: origin, URL: origin + "/go", Method: "PUT", TimeoutSeconds: 10, Body: []byte(`{"test":true}`), Headers: map[string]string{"X-Workflow-Trace": "ok"}}
	p.RetryCount = new(int)
	got, err := client.Request(t.Context(), "request:1", p)
	if err != nil || got.Status != 409 || got.ContentType != "application/problem+json" || got.Body.(map[string]any)["reason"] != "duplicate" {
		t.Fatal(got, err)
	}
	var step workflows.Node
	if err := json.Unmarshal([]byte(`{"kind":"http","http":{"method":"POST","url":{"literal":"/raw"},"origin":"https://receiver.example.test","bodyMode":"raw","rawBody":"  Order #{{input.id}}: {{input.note}}\n","headerEntries":[{"key":{"literal":"X-Workflow-Trace"},"value":{"literal":"ok"}}]}}`), &step); err != nil {
		t.Fatal(err)
	}
	frame := workflows.Frame{}
	frame.Put("input.id", "integer", int64(45))
	frame.Put("input.note", "text", "{{literal}}")
	raw, err := step.HTTPPayload(frame, nil)
	if err != nil {
		t.Fatal(err)
	}
	if got, err := client.Request(t.Context(), "request:1", raw); err != nil || got.Status != 204 {
		t.Fatal(got, err)
	}
	*p.RetryCount = 1
	p.URL, p.Method, p.Body = origin+"/again", "GET", nil
	got, err = client.Request(t.Context(), "request:1", p)
	if err != nil || got.Status != 302 || got.Body != "redirected" {
		t.Fatal(got, err)
	}
	p.URL = origin + "/quota"
	got, err = client.Request(t.Context(), "request:1", p)
	if err != nil || got.Status != 429 || got.RetryAfter != "75" || got.Body != nil {
		t.Fatal("lost quota pause", got, err)
	}
	for _, bad := range []string{origin + "/too-big", origin + "/bad", "https://wrong.example.org/go", origin + "/go?x=1"} {
		p.URL = bad
		if _, err := client.Request(t.Context(), "request:1", p); !errors.Is(err, jobs.ErrPermanent) {
			t.Fatal("unexpected error", err)
		}
	}
}

func TestPushClientRestrictsResolvedDestinations(t *testing.T) {
	for _, addr := range []string{"127.0.0.1:443", "[::1]:443", "[::ffff:10.1.1.1]:443", "192.168.10.1:443", "169.254.169.254:443", "[fc00::1]:443", "100.64.10.1:443", "8.8.8.8:80"} {
		if err := checkAddress("tcp", addr, nil); err == nil {
			t.Errorf("accepted %q", addr)
		}
	}
	if err := checkAddress("tcp", "8.8.8.8:443", nil); err != nil {
		t.Fatal(err)
	}
}
func TestWebhookTransportSignsAndDoesNotRedirect(t *testing.T) {
	var calls atomic.Int32
	body := []byte(`{"subject":"demo"}`)
	var secret [32]byte
	rand.Read(secret[:])
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		raw, err := io.ReadAll(r.Body)
		want, media := body, "application/json"
		switch r.Header.Get("Idempotency-Key") {
		case "plain":
			want, media = []byte("a=5&b=6"), "text/plain; charset=utf-8"
		case "empty":
			want, media = nil, ""
		case "delivery-1", "quota":
		default:
			t.Error("unexpected delivery")
		}
		if err != nil || !bytes.Equal(raw, want) || r.Method != "POST" || r.Host != "receiver.example.test" || r.URL.Path != "/entry" ||
			r.Header.Get("Content-Type") != media || r.Header.Get("Authorization") != "" ||
			r.Header.Get("Accept-Language") != "en-US" || r.Header.Get("X-Request-ID") != "request-1" {
			t.Error("unexpected webhook request")
		}
		stamp := r.Header.Get("X-MP-Timestamp")
		ts, err := strconv.ParseInt(stamp, 10, 64)
		mac := hmac.New(sha256.New, secret[:])
		mac.Write([]byte(stamp + "."))
		mac.Write(raw)
		if err != nil || time.Since(time.Unix(ts, 0)) > time.Minute || r.Header.Get("X-MP-Signature") != "sha256="+hex.EncodeToString(mac.Sum(nil)) {
			t.Error("invalid webhook signature")
		}
		if r.Header.Get("Idempotency-Key") == "quota" {
			w.Header().Set("Retry-After", "89")
			w.WriteHeader(429)
			return
		}
		w.Header().Set("Location", "/moved")
		w.WriteHeader(http.StatusTemporaryRedirect)
	}))
	defer server.Close()
	client := NewClient()
	tr := client.http.Transport.(*http.Transport)
	defer tr.CloseIdleConnections()
	if tr.Proxy != nil || client.http.Timeout <= 0 || tr.MaxResponseHeaderBytes == 0 {
		t.Fatal("unbounded transport")
	}
	// Exercise the real resolver and socket guard before routing only the
	// successful TLS case to the local, test-owned listener.
	if conn, err := tr.DialContext(t.Context(), "tcp", "localhost:443"); !errors.Is(err, jobs.ErrPermanent) {
		if conn != nil {
			conn.Close()
		}
		t.Fatal("resolved local address was not rejected by policy", err)
	}
	tr.TLSClientConfig = server.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
	tr.TLSClientConfig.ServerName = "example.com"
	tr.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "tcp", server.Listener.Addr().String())
	}
	for _, url := range []string{"http://receiver.test", "https://user@receiver.test", "https://127.0.0.1", "https://a.local", "https://receiver.test:9443", "https://receiver.test/?key=data", "https://receiver.test/#fragment", "https://receiver.test/\n"} {
		if _, err := client.Post(t.Context(), url, "delivery-1", body, secret[:], nil); !errors.Is(err, jobs.ErrPermanent) {
			t.Error("accepted invalid endpoint", err)
		}
	}
	if _, err := client.Post(t.Context(), "https://receiver.example.test/entry", "delivery-1", body, nil, nil); !errors.Is(err, jobs.ErrPermanent) {
		t.Fatal("sent unsigned delivery", err)
	}
	for k, v := range map[string]string{"Authorization": "x", "X-MP-Signature": "x", "X-Request-ID": "x\r\nY: z"} {
		if _, err := client.Post(t.Context(), "https://receiver.example.test/entry", "delivery-1", body, secret[:], map[string]string{k: v}); !errors.Is(err, jobs.ErrPermanent) {
			t.Fatal("accepted invalid header", k, err)
		}
	}
	headers := map[string]string{"Accept-Language": "en-US", "X-Request-ID": "request-1"}
	status, err := client.Post(t.Context(), "https://receiver.example.test/entry", "delivery-1", body, secret[:], headers)
	if err != nil || status != 307 || calls.Load() != 1 {
		t.Fatal("redirect followed", status, err, calls.Load())
	}
	for id, data := range map[string][]byte{"plain": []byte("a=5&b=6"), "empty": nil} {
		status, err := client.Post(t.Context(), "https://receiver.example.test/entry", id, data, secret[:], headers)
		if err != nil || status != 307 {
			t.Fatal(id, status, err)
		}
	}
	status, err = client.Post(t.Context(), "https://receiver.example.test/entry", "quota", body, secret[:], headers)
	var pause *workflows.HTTPThrottle
	if status != 429 || !errors.As(err, &pause) || pause.RetryAfter != "89" {
		t.Fatal("missing signed retry delay", status, err)
	}
	tr.CloseIdleConnections()
	tr.DialContext = func(context.Context, string, string) (net.Conn, error) {
		return nil, errors.New("private upstream error")
	}
	_, err = client.Post(t.Context(), "https://receiver.example.test/private", "delivery-1", body, secret[:], nil)
	if !errors.Is(err, errUnavailable) {
		t.Fatal("unexpected provider error")
	}
}
