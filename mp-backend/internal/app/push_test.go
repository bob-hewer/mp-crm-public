package app

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	webpush "github.com/SherClockHolmes/webpush-go"
	"mpcrm/internal/core/push"
)

func TestPushClientRestrictsResolvedDestinations(t *testing.T) {
	for _, addr := range []string{"127.0.0.1:443", "[::1]:443", "[::ffff:10.1.1.1]:443", "192.168.10.1:443", "169.254.169.254:443", "[fc00::1]:443", "100.64.10.1:443", "8.8.8.8:80"} {
		if err := checkPushAddress("tcp", addr, nil); err == nil {
			t.Errorf("accepted %q", addr)
		}
	}
	if err := checkPushAddress("tcp", "8.8.8.8:443", nil); err != nil {
		t.Fatal(err)
	}
}

func TestPushSendsVAPIDWakeupAndStopsAtRedirect(t *testing.T) {
	var calls atomic.Int32
	const origin = "https://crm.example.test"
	const host = "fcm.googleapis.com"
	var target push.Target
	var err error
	target.PrivateKey, target.PublicKey, err = webpush.GenerateVAPIDKeys()
	if err != nil {
		t.Fatal(err)
	}
	_, target.Subscription.Keys.P256dh, err = webpush.GenerateVAPIDKeys()
	if err != nil {
		t.Fatal(err)
	}
	var auth [16]byte
	rand.Read(auth[:])
	target.Subscription.Endpoint = "https://" + host + "/fcm/send/example"
	target.Subscription.Keys.Auth = base64.RawURLEncoding.EncodeToString(auth[:])
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Host != host || r.Method != "POST" || r.URL.Path != "/fcm/send/example" || r.Header.Get("TTL") != "600" || r.Header.Get("Topic") != "inbox" || r.Header.Get("Content-Encoding") != "aes128gcm" {
			t.Error("wrong push request")
		}
		raw, err := io.ReadAll(r.Body)
		if err != nil || len(raw) != 128 {
			t.Error("wrong encrypted wake-up size", len(raw), err)
		}
		header := r.Header.Get("Authorization")
		parts := strings.Split(header, ".")
		if len(parts) != 3 || !strings.HasPrefix(header, "vapid t=") || !strings.HasSuffix(header, "k="+target.PublicKey) {
			t.Error("missing VAPID signature")
			return
		}
		claims, err := base64.RawURLEncoding.DecodeString(parts[1])
		var payload struct{ Aud, Sub string }
		if err != nil || json.Unmarshal(claims, &payload) != nil || payload.Aud != "https://"+host || payload.Sub != origin {
			t.Error("incorrect provider audience or contact")
		}
		w.Header().Set("Location", "/moved")
		w.WriteHeader(http.StatusTemporaryRedirect)
	}))
	defer server.Close()
	client := pushClient()
	transport := client.Transport.(*http.Transport)
	defer transport.CloseIdleConnections()
	if transport.Proxy != nil || client.Timeout <= 0 {
		t.Fatal("missing bounded direct transport")
	}
	// All dials terminate at this local TLS fixture, including any redirect.
	transport.TLSClientConfig = server.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
	transport.TLSClientConfig.ServerName = "example.com"
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "tcp", server.Listener.Addr().String())
	}
	code, err := pushSender(client, origin)(t.Context(), target)
	if err != nil || code != 307 || calls.Load() != 1 {
		t.Fatal(code, calls.Load(), err)
	}
}
