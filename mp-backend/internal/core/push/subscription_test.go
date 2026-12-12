package push

import (
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"strings"
	"testing"
)

func TestPushDestinationAndBrowserKeys(t *testing.T) {
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	s := Subscription{Endpoint: "https://fcm.googleapis.com/fcm/send/sub", Keys: Keys{
		P256dh: base64.RawURLEncoding.EncodeToString(key.PublicKey().Bytes()),
		Auth:   base64.RawURLEncoding.EncodeToString(make([]byte, 16)),
	}}
	if !s.Valid() {
		t.Fatal("valid browser subscription rejected")
	}
	for _, host := range []string{"updates.push.services.mozilla.com", "web.push.apple.com", "db5.notify.windows.com"} {
		if !ValidEndpoint("https://" + host + "/token?q=value") {
			t.Error(host)
		}
	}
	for _, bad := range []string{"", "http://fcm.googleapis.com/x", "https://example.test/x", "https://127.0.0.1/x", "https://fcm.googleapis.com@x.test/t", "https://x@fcm.googleapis.com/t", "https://fcm.googleapis.com:443/x", "https://fcm.googleapis.com/", "https://fcm.googleapis.com/t#s", "https://fcm.googleapis.com/x y", "https://fcm.googleapis.com/x\ny", "https://fcm.googleapis.com/\\x", "https://notify.windows.com.example.test/t", s.Endpoint + strings.Repeat("x", 2048)} {
		if ValidEndpoint(bad) {
			t.Errorf("accepted %q", bad)
		}
	}
	invalid := s
	invalid.Keys.P256dh = base64.RawURLEncoding.EncodeToString(make([]byte, 65))
	if invalid.Valid() {
		t.Fatal("invalid curve point accepted")
	}
	invalid = s
	invalid.Keys.Auth = "short"
	if invalid.Valid() {
		t.Fatal("short auth accepted")
	}
}
