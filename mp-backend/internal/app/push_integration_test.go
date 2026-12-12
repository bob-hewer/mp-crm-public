package app

import (
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"strings"
	"testing"
)

func testBrowserPush(t *testing.T, admin, member browserIAMClient) {
	const base = "/api/web/notifications/push"
	const path = base + "/subscription"
	var a, b struct{ CSRFToken string }
	admin.call("GET", "/api/web/iam/session", "", nil, 200, &a)
	member.call("GET", "/api/web/iam/session", "", nil, 200, &b)
	admin.call("GET", "/api/v1/notifications/push/config", "", nil, 404, nil)
	var cfg map[string]string
	admin.call("GET", base+"/config", "", nil, 200, &cfg)
	key, err := base64.RawURLEncoding.DecodeString(cfg["publicKey"])
	if len(cfg) != 1 || err != nil {
		t.Fatal("expected only a public key")
	}
	if _, err := ecdh.P256().NewPublicKey(key); err != nil {
		t.Fatal(err)
	}
	device, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	public := base64.RawURLEncoding.EncodeToString(device.PublicKey().Bytes())
	const endpoint = `"endpoint":"https://fcm.googleapis.com/fcm/send/browser"`
	payload := `{` + endpoint + `,"keys":{"auth":"AAAAAAAAAAAAAAAAAAAAAA","p256dh":"` + public + `"},"expirationTime":null}`
	address := []byte("{" + endpoint + "}")
	for _, bad := range []string{
		strings.Replace(payload, "fcm.googleapis.com", "example.test", 1),
		strings.Replace(payload, "null", "1", 1), strings.Replace(payload, "null", "0", 1),
		strings.Replace(payload, "null", `null,"userId":"someone"`, 1),
		strings.Replace(payload, "null", `null,"ExpirationTime":null`, 1),
		strings.Replace(payload, "null", `null,"expirationTime":null`, 1),
		strings.Replace(payload, public, "bad", 1),
	} {
		admin.call("PUT", path, a.CSRFToken, []byte(bad), 400, nil)
	}
	admin.call("PUT", path+"?userId=other", a.CSRFToken, []byte(payload), 400, nil)
	admin.call("PUT", path, a.CSRFToken, []byte(payload), 204, nil)
	admin.call("PUT", path, a.CSRFToken, []byte(payload), 204, nil)
	status := func(client browserIAMClient, csrf string, want bool) {
		t.Helper()
		var state struct{ Enabled *bool }
		client.call("POST", path+"/status", csrf, address, 200, &state)
		if state.Enabled == nil || *state.Enabled != want {
			t.Fatal("unexpected subscription status")
		}
	}
	status(admin, a.CSRFToken, true)
	status(member, b.CSRFToken, false)
	member.call("DELETE", path, b.CSRFToken, address, 204, nil)
	status(admin, a.CSRFToken, true)
	admin.call("DELETE", path, a.CSRFToken, address, 204, nil)
	status(admin, a.CSRFToken, false)
	admin.call("DELETE", path, a.CSRFToken, address, 204, nil)
}
