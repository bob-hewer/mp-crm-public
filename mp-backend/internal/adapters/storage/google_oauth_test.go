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
						body = `{"access_token":"initial","refresh_token":"offline","token_type":"Bearer","expires_in":3600,"scope":"https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/drive"}`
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
	if q.Get("response_type") != "code" || q.Get("state") != "nonce" || q.Get("redirect_uri") != callback || q.Get("access_type") != "offline" || q.Get("code_challenge_method") != "S256" || q.Get("code_challenge") == "" || q.Get("scope") != "https://www.googleapis.com/auth/drive" || !strings.Contains(q.Get("prompt"), "consent") {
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
	rootWritable := true
	entry := func(id, parent string, write bool) string {
		return strings.Replace(browserFolder(id, "Reports", parent, "", write), `,"driveId":""`, "", 1)
	}
	p := &GoogleDrive{OAuth: func(string) (string, string, bool) { return "client", "secret", true }, transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		var body string
		switch r.Method + " " + r.URL.Path {
		case "POST /token":
			body = `{"access_token":"active","token_type":"Bearer","expires_in":3600}`
		case "GET /drive/v3/files/root":
			body = entry("my-drive", "", rootWritable)
		case "GET /drive/v3/files":
			q := r.URL.Query()
			if q.Get("driveId") != "" || q.Get("corpora") != "user" {
				t.Fatal("broad shared Drive query")
			}
			if strings.Contains(q.Get("q"), "'my-drive' in parents") {
				body = `{"files":[` + entry("first", "my-drive", true) + "," + entry("second", "my-drive", true) + "," + entry("unrelated", "elsewhere", true) + "]}"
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
			if parent != "my-drive" && parent != "second" {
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
	rootWritable = false
	if page, err := p.ListFolders(ctx, c, "", ""); err != nil || !page.ReadOnly {
		t.Fatal("read-only My Drive offered for writing", err)
	}
	if _, err := p.CreateFolder(ctx, c, "", "Reports"); err != storage.ErrProviderDenied {
		t.Fatal("created in read-only My Drive", err)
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

func TestGoogleDriveSignInRequiresFullDriveGrant(t *testing.T) {
	for _, scope := range []string{"", "https://www.googleapis.com/auth/drive.file", "https://www.googleapis.com/auth/drive.readonly https://www.googleapis.com/auth/drive.file"} {
		t.Run(scope, func(t *testing.T) {
			p := &GoogleDrive{OAuth: func(string) (string, string, bool) { return "client", "secret", true }, transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				if r.URL.String() != googleTokenEndpoint {
					t.Fatal("looked up account with an unconfirmed Drive grant")
				}
				body := `{"access_token":"initial","refresh_token":"offline","token_type":"Bearer","expires_in":3600,"scope":"` + scope + `"}`
				return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{"Content-Type": {"application/json"}}, Request: r}, nil
			})}
			if _, err := p.ExchangeOAuth(t.Context(), "https://crm.example/callback", "code", "verifier"); err != storage.ErrProviderDenied {
				t.Fatal("insufficient access accepted", err)
			}
		})
	}
}

func TestGoogleOAuthBrowsesSharedFoldersAndDrives(t *testing.T) {
	ctx := t.Context()
	c := storage.Config{Type: "google_drive", OAuth: true, Options: map[string]string{"user_id": "user", "refresh_token": "offline"}}
	p := &GoogleDrive{OAuth: func(string) (string, string, bool) { return "client", "secret", true }, transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		q := r.URL.Query()
		var body string
		switch r.Method + " " + r.URL.Path {
		case "POST /token":
			body = `{"access_token":"active","token_type":"Bearer","expires_in":3600,"scope":"https://www.googleapis.com/auth/drive"}`
		case "GET /drive/v3/drives":
			if q.Get("pageToken") != "next-drive" || q.Has("useDomainAdminAccess") {
				t.Fatal(q)
			}
			body = `{"drives":[{"id":"team","name":"Studio"}]}`
		case "GET /drive/v3/files":
			if q.Get("supportsAllDrives") != "true" || q.Get("includeItemsFromAllDrives") != "true" || !strings.Contains(q.Get("q"), driveFolderMIME) || !strings.Contains(q.Get("q"), "trashed = false") {
				t.Fatal(q)
			}
			switch {
			case q.Get("corpora") == "user" && !q.Has("driveId") && strings.Contains(q.Get("q"), "sharedWithMe = true"):
				if q.Get("pageToken") != "next-folder" {
					t.Fatal(q)
				}
				// A directly shared folder need not expose its parent to this account.
				personal := strings.Replace(browserFolder("invited", "Reports", "hidden", "", true), `"parents":["hidden"],`, "", 1)
				shared := browserFolder("nested", "Reports", "team", "team", true)
				body = `{"files":[` + personal + "," + shared + "," + strings.Replace(shared, driveFolderMIME, "application/vnd.google-apps.shortcut", 1) + `],"nextPageToken":"more"}`
			case q.Get("corpora") == "drive" && q.Get("driveId") == "team" && strings.Contains(q.Get("q"), "'team' in parents"):
				body = `{"files":[` + browserFolder("nested", "Reports", "team", "team", true) + `]}`
			case q.Get("corpora") == "user" && strings.Contains(q.Get("q"), "'invited' in parents"):
				body = `{"files":[]}`
			default:
				t.Fatal(q)
			}
		case "GET /drive/v3/files/invited":
			body = browserFolder("invited", "Reports", "hidden", "", true)
		case "GET /drive/v3/files/team":
			body = browserFolder("team", "Studio", "", "team", false)
		case "GET /drive/v3/files/nested":
			body = browserFolder("nested", "Reports", "team", "team", true)
		default:
			t.Fatal("unexpected Drive request", r.URL.Path)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{"Content-Type": {"application/json"}}, Request: r}, nil
	})}
	shared, err := p.ListFolders(ctx, c, "@shared-with-me", "next-folder")
	if err != nil || !shared.ReadOnly || len(shared.Folders) != 2 || shared.Folders[0].ID != "invited" || shared.Folders[1].ID != "nested" || shared.NextCursor != "more" {
		t.Fatal(shared, err)
	}
	if page, err := p.ListFolders(ctx, c, shared.Folders[0].ID, ""); err != nil || page.ReadOnly {
		t.Fatal(page, err)
	}
	drives, err := p.ListFolders(ctx, c, "@shared-drives", "next-drive")
	if err != nil || !drives.ReadOnly || len(drives.Folders) != 1 || drives.Folders[0].ID != "team" {
		t.Fatal(drives, err)
	}
	page, err := p.ListFolders(ctx, c, drives.Folders[0].ID, "")
	if err != nil || !page.ReadOnly || len(page.Folders) != 1 || page.Folders[0].ID != "nested" {
		t.Fatal(page, err)
	}
	saved, err := p.PrepareOAuth(ctx, c, page.Folders[0].ID, nil)
	if err != nil || saved.Options["root_folder_id"] != "nested" {
		t.Fatal("wrong shared destination", err)
	}
	if _, err := p.PrepareOAuth(ctx, c, "team", nil); err != storage.ErrProviderDenied {
		t.Fatal("saved a read-only drive", err)
	}
	for _, collection := range []string{"@shared-with-me", "@shared-drives"} {
		if _, err := p.CreateFolder(ctx, c, collection, "New"); err != storage.ErrInvalid {
			t.Fatal("created in a virtual collection", err)
		}
		if _, err := p.PrepareOAuth(ctx, c, collection, nil); err != storage.ErrInvalid {
			t.Fatal("saved a virtual collection", err)
		}
	}
}
