package storageadapter

import (
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"mpcrm/internal/core/storage"
)

func TestYandexDiskConsentAndVerifiedAccount(t *testing.T) {
	const callback = "https://crm.example/api/web/admin/storage/oauth/yandex_disk/callback"
	ready := false
	p := YandexDisk{OAuth: func(provider string) (string, string, bool) {
		if provider != "yandex" {
			t.Fatal("wrong installation client")
		}
		return "installation", "client-secret", ready
	}}
	if p.OAuthReady() {
		t.Fatal("sign-in enabled without a client")
	}
	ready = true
	target, err := p.OAuthURL(callback, "nonce", "verifier")
	u, parseErr := url.Parse(target)
	if err != nil || parseErr != nil || u.Scheme != "https" || u.Host != "oauth.yandex.ru" || u.Path != "/authorize" || strings.Contains(target, "secret") || strings.Contains(target, "verifier") {
		t.Fatal("unsafe consent URL")
	}
	q := u.Query()
	if q.Get("client_id") != "installation" || q.Get("redirect_uri") != callback || q.Get("state") != "nonce" ||
		q.Get("response_type") != "code" || q.Get("force_confirm") != "yes" ||
		q.Get("code_challenge_method") != "S256" || q.Get("code_challenge") == "" ||
		q.Get("scope") != "cloud_api:disk.info cloud_api:disk.read cloud_api:disk.write" {
		t.Fatal("missing account choice, PKCE or Disk permissions")
	}
	original := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = original })
	http.DefaultTransport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
		status := 200
		var body string
		switch r.URL.Host + r.URL.Path {
		case "oauth.yandex.ru/token":
			if r.Method != "POST" || r.URL.RawQuery != "" || r.FormValue("grant_type") != "authorization_code" ||
				r.FormValue("client_id") != "installation" || r.FormValue("client_secret") != "client-secret" ||
				r.FormValue("code_verifier") != "verifier" {
				t.Fatal("bad code exchange")
			}
			switch r.FormValue("code") {
			case "denied":
				status = 400
				body = `{"error":"invalid_grant","error_description":"client-secret"}`
			case "partial":
				body = `{"access_token":"partial","token_type":"bearer","scope":"cloud_api:disk.info"}`
			case "accepted":
				body = `{"access_token":"access","refresh_token":"renew","token_type":"bearer","expires_in":3600}`
			default:
				t.Fatal("wrong code")
			}
		case "cloud-api.yandex.net/v1/disk":
			if r.Header.Get("Authorization") != "OAuth access" || r.URL.Query().Get("fields") != "user.uid" {
				t.Fatal("wrong identity lookup")
			}
			body = `{"user":{"uid":123}}`
		default:
			t.Fatal("unexpected provider endpoint")
		}
		return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{"Content-Type": {"application/json"}}, Request: r}, nil
	})
	for _, code := range []string{"denied", "partial"} {
		if _, err := p.ExchangeOAuth(t.Context(), callback, code, "verifier"); !errors.Is(err, storage.ErrProviderDenied) || strings.Contains(err.Error(), "secret") {
			t.Fatal("provider error not sanitized or incomplete scope accepted")
		}
	}
	draft, err := p.ExchangeOAuth(t.Context(), callback, "accepted", "verifier")
	if err != nil || !draft.OAuth || draft.Type != "yandex_disk" || len(draft.Options) != 2 ||
		draft.Options["user_id"] != "123" || draft.Options["access_token"] != "access" {
		t.Fatal("unexpected account or retained unnecessary credentials", err)
	}
	if _, err := p.Prepare(t.Context(), draft); err == nil {
		t.Fatal("manual setup accepted an OAuth configuration")
	}
}

func TestYandexDiskOAuthKeepsTheChosenDiskAndFolder(t *testing.T) {
	ctx := t.Context()
	p := YandexDisk{OAuth: func(string) (string, string, bool) { return "id", "secret", true }}
	original := http.DefaultTransport
	t.Cleanup(func() { http.DefaultTransport = original })
	http.DefaultTransport = diskFolderFixture(t, 200, func(r *http.Request) (int, string) {
		if r.Method != "GET" || r.URL.Query().Get("fields") != "type" {
			t.Fatal("save must only verify the selected folder")
		}
		switch r.URL.Query().Get("path") {
		case "disk:/", "disk:/Studio/📁 Архив":
			return 200, `{"type":"dir"}`
		case "disk:/gone":
			return 404, "{}"
		case "disk:/private":
			return 403, "{}"
		default:
			t.Fatal("wrong destination")
			return 500, ""
		}
	}).transport
	draft := storage.Config{Type: "yandex_disk", OAuth: true, Options: map[string]string{"access_token": "test-token", "user_id": "42"}}
	for _, tc := range []struct {
		folder string
		want   error
	}{
		{"gone", storage.ErrNotFound}, {"private", storage.ErrProviderDenied}, {"../outside", storage.ErrInvalid}, {"", nil},
	} {
		if _, err := p.PrepareOAuth(ctx, draft, tc.folder, nil); !errors.Is(err, tc.want) {
			t.Fatal(tc.folder, err)
		}
	}
	const folder = "Studio/📁 Архив"
	saved, err := p.PrepareOAuth(ctx, draft, folder, nil)
	if err != nil || saved.Root != folder || !saved.OAuth || !p.SameCredentialTarget(saved, saved) {
		t.Fatal("could not select Disk folder", err)
	}
	reconnected, err := p.PrepareOAuth(ctx, draft, "", &saved)
	if err != nil || reconnected.Root != folder || !p.SameCredentialTarget(saved, reconnected) {
		t.Fatal("reconnection changed the root", err)
	}
	if _, err := p.PrepareOAuth(ctx, draft, "other", &saved); !errors.Is(err, storage.ErrConflict) {
		t.Fatal("allowed a changed folder")
	}
	manual := saved
	manual.OAuth = false
	if p.SameCredentialTarget(saved, manual) || p.SameCredentialTarget(manual, saved) || p.Destination(saved) != p.Destination(manual) {
		t.Fatal("credential rotation changed the sign-in method or bypassed duplicate detection")
	}
	saved.Options = map[string]string{"user_id": "43", "access_token": "old"}
	if _, err := p.PrepareOAuth(ctx, draft, "", &saved); !errors.Is(err, storage.ErrConflict) {
		t.Fatal("allowed a different Disk")
	}
}
