package storageadapter

import (
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"strings"
	"testing"

	"mpcrm/internal/core/storage"
)

func TestGoogleDriveOfflineConsentAndRestart(t *testing.T) {
	const callback = "https://crm.example/api/web/admin/storage/oauth/google_drive/callback"
	ready := true
	refreshes := 0
	newAdapter := func() *GoogleDrive {
		return &GoogleDrive{
			OAuth: func(provider string) (string, string, bool) {
				if provider != "google" {
					t.Fatal("wrong provider")
				}
				return "client", "client-secret", ready
			},
			transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				var body string
				switch r.URL.Host + r.URL.Path {
				case "oauth2.googleapis.com/token":
					if r.Method != "POST" || r.FormValue("client_secret") != "client-secret" || r.FormValue("client_id") != "client" {
						t.Fatal("wrong token request")
					}
					switch r.FormValue("grant_type") {
					case "authorization_code":
						if r.FormValue("code_verifier") != "verifier" || r.FormValue("redirect_uri") != callback || r.FormValue("code") != "code" {
							t.Fatal("wrong code exchange")
						}
						body = `{"access_token":"initial","refresh_token":"offline","token_type":"Bearer","expires_in":3600}`
					case "refresh_token":
						if r.FormValue("refresh_token") != "offline" {
							t.Fatal("wrong refresh")
						}
						refreshes++
						body = `{"access_token":"renewed","token_type":"Bearer","expires_in":3600}`
					default:
						t.Fatal("wrong OAuth grant")
					}
				case "www.googleapis.com/drive/v3/about":
					if r.Header.Get("Authorization") != "Bearer initial" || r.URL.Query().Get("fields") != "user(permissionId)" {
						t.Fatal("wrong identity lookup")
					}
					body = `{"user":{"permissionId":"1001"}}`
				case "www.googleapis.com/drive/v3/files/selected":
					if refreshes > 0 && r.Header.Get("Authorization") != "Bearer renewed" {
						t.Fatal("no refreshed token")
					}
					body = browserFolder("selected", "Reports", "MyRoot", "", true)
				default:
					t.Fatal("unexpected provider endpoint")
				}
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{"Content-Type": {"application/json"}}, Request: r}, nil
			}),
		}
	}
	p := newAdapter()
	target, err := p.OAuthURL(callback, "nonce", "verifier")
	u, parseErr := url.Parse(target)
	if err != nil || parseErr != nil || u.Scheme != "https" || u.Host != "accounts.google.com" || u.Path != "/o/oauth2/v2/auth" || strings.Contains(target, "secret") {
		t.Fatal("unsafe consent redirect")
	}
	q := u.Query()
	if q.Get("response_type") != "code" || q.Get("state") != "nonce" || q.Get("redirect_uri") != callback || q.Get("access_type") != "offline" || q.Get("code_challenge_method") != "S256" || q.Get("code_challenge") == "" || q.Get("scope") != "https://www.googleapis.com/auth/drive.file" || !strings.Contains(q.Get("prompt"), "consent") {
		t.Fatal("incomplete offline authorization")
	}
	draft, err := p.ExchangeOAuth(t.Context(), callback, "code", "verifier")
	if err != nil {
		t.Fatal(err)
	}
	saved, err := p.PrepareOAuth(t.Context(), draft, "selected", nil)
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(saved)
	if strings.Contains(string(raw), "initial") || strings.Contains(string(raw), "client-secret") || !saved.OAuth || saved.Options["user_id"] != "1001" {
		t.Fatal("wrong private credential shape")
	}
	if _, err := p.Prepare(t.Context(), saved); err == nil {
		t.Fatal("accepted private fields through manual setup")
	}
	ready = false
	restarted := newAdapter()
	if restarted.OAuthReady() || restarted.Validate(saved) != nil || restarted.googleFolderAccess(t.Context(), saved) == nil {
		t.Fatal("missing client must suspend access, preserving saved configuration")
	}
	ready = true
	if restarted.googleFolderAccess(t.Context(), saved) != nil || refreshes != 1 {
		t.Fatal("saved connection did not obtain a new token after restart")
	}
	if _, err := restarted.PrepareOAuth(t.Context(), storage.Config{}, "selected", nil); err == nil {
		t.Fatal("empty credential accepted")
	}
}

func TestGoogleOAuthFoldersUseMyDriveAndKeepAccountAndFolder(t *testing.T) {
	ctx := t.Context()
	c := storage.Config{Type: "google_drive", OAuth: true, Options: map[string]string{"user_id": "user1", "refresh_token": "offline"}}
	entry := func(id, parent string, write bool) string {
		return strings.Replace(browserFolder(id, "Reports", parent, "", write), `,"driveId":""`, "", 1)
	}
	p := &GoogleDrive{OAuth: func(string) (string, string, bool) { return "client", "secret", true }, transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		var body string
		switch r.Method + " " + r.URL.Path {
		case "POST /token":
			body = `{"access_token":"active","token_type":"Bearer","expires_in":3600}`
		case "GET /drive/v3/files":
			q := r.URL.Query()
			if q.Get("driveId") != "" || q.Get("corpora") != "user" {
				t.Fatal("broad shared Drive query")
			}
			if strings.Contains(q.Get("q"), "'root' in parents") {
				body = `{"files":[` + entry("first", "my-drive", true) + "," + entry("second", "my-drive", true) + "]}"
			} else if strings.Contains(q.Get("q"), "'second' in parents") || strings.Contains(q.Get("q"), "'readonly' in parents") {
				body = `{"files":[]}`
			} else {
				t.Fatal("wrong parent")
			}
		case "POST /drive/v3/files":
			var folder struct {
				Name    string
				Parents []string
			}
			if json.NewDecoder(r.Body).Decode(&folder) != nil || folder.Name != "Reports" || len(folder.Parents) != 1 {
				t.Fatal("bad create request")
			}
			parent := folder.Parents[0]
			if parent == "root" {
				parent = "my-drive"
			} else if parent != "second" {
				t.Fatal("wrong create parent")
			}
			body = entry("created", parent, true)
		case "GET /drive/v3/files/second":
			body = entry("second", "my-drive", true)
		case "GET /drive/v3/files/readonly":
			body = entry("readonly", "my-drive", false)
		default:
			t.Fatal("unexpected endpoint")
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{"Content-Type": {"application/json"}}, Request: r}, nil
	})}
	page, err := p.ListFolders(ctx, c, "", "")
	if err != nil || len(page.Folders) != 2 || page.Folders[0].ID != "first" || page.Folders[1].ID != "second" {
		t.Fatal("same-name folders lost", err)
	}
	for _, parent := range []string{"", "second"} {
		f, err := p.CreateFolder(ctx, c, parent, "Reports")
		if err != nil || f.ID != "created" {
			t.Fatal("create in My Drive", err)
		}
	}
	if _, err := p.ListFolders(ctx, c, "second", ""); err != nil {
		t.Fatal(err)
	}
	if page, err := p.ListFolders(ctx, c, "readonly", ""); err != nil || !page.ReadOnly {
		t.Fatal("read-only destination offered for writing", err)
	}
	if _, err := p.CreateFolder(ctx, c, "readonly", "Reports"); err != storage.ErrProviderDenied {
		t.Fatal("creation without write capability")
	}
	saved, err := p.PrepareOAuth(ctx, c, "second", nil)
	if err != nil {
		t.Fatal(err)
	}
	updated, err := p.PrepareOAuth(ctx, c, "", &saved)
	if err != nil || !p.SameCredentialTarget(saved, updated) {
		t.Fatal("lost original destination")
	}
	c.Options["user_id"] = "user2"
	if _, err := p.PrepareOAuth(ctx, c, "", &saved); err != storage.ErrConflict {
		t.Fatal("authorized a different account")
	}
}
