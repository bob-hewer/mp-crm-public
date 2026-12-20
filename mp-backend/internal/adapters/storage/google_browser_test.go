package storageadapter

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"mpcrm/internal/core/storage"
)

// Exercise the browser through its exported methods, including the production
// service-account token exchange, without addressing any live provider.
func googleBrowserFixture(t *testing.T, scope string, api func(*http.Request) (int, string)) (*GoogleDrive, storage.Config) {
	t.Helper()
	opts := googleOptions(t)
	delete(opts, "root_folder_id")
	tr := roundTripFunc(func(r *http.Request) (*http.Response, error) {
		t.Helper()
		status, body := 200, ""
		switch r.URL.Host {
		case "oauth2.googleapis.com":
			if r.Method != "POST" || r.URL.Path != "/token" || r.ParseForm() != nil {
				t.Fatal("unexpected OAuth endpoint")
			}
			token := strings.Split(r.Form.Get("assertion"), ".")
			if len(token) != 3 {
				t.Fatal("missing assertion")
			}
			data, err := base64.RawURLEncoding.DecodeString(token[1])
			var claims map[string]any
			if err != nil || json.Unmarshal(data, &claims) != nil || claims["scope"] != "https://www.googleapis.com/auth/"+scope || claims["sub"] != nil {
				t.Fatal("incorrect OAuth scope or delegated identity")
			}
			body = `{"access_token":"synthetic","token_type":"Bearer","expires_in":3600}`
		case "www.googleapis.com":
			if r.Header.Get("Authorization") != "Bearer synthetic" || r.URL.Query().Get("useDomainAdminAccess") != "" {
				t.Fatal("wrong authority")
			}
			status, body = api(r)
		default:
			t.Fatalf("unexpected endpoint %s", r.URL.Host)
		}
		return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{"Content-Type": []string{"application/json"}}, Request: r}, nil
	})
	return &GoogleDrive{transport: tr}, storage.Config{Type: "google_drive", Options: opts}
}
func browserFolder(id, name, parent, drive string, add bool) string {
	return fmt.Sprintf(`{"id":%q,"name":%q,"parents":[%q],"mimeType":"application/vnd.google-apps.folder","driveId":%q,"trashed":false,"capabilities":{"canListChildren":true,"canAddChildren":%t}}`, id, name, parent, drive, add)
}
func TestGoogleBrowserListsOnlySharedDrivesAndTheirFolders(t *testing.T) {
	calls := 0
	d, c := googleBrowserFixture(t, "drive.readonly", func(r *http.Request) (int, string) {
		calls++
		q := r.URL.Query()
		if r.Method != "GET" {
			t.Fatal("listing mutated provider")
		}
		switch r.URL.Path {
		case "/drive/v3/drives":
			if q.Get("pageToken") != "older/token+1" || q.Get("pageSize") != "50" {
				t.Fatal(q)
			}
			return 200, `{"drives":[{"id":"shared-one","name":"Рабочий диск"}],"nextPageToken":"continue="}`
		case "/drive/v3/files/shared-one":
			return 200, browserFolder("shared-one", "Рабочий диск", "", "shared-one", true)
		case "/drive/v3/files":
			if q.Get("corpora") != "drive" || q.Get("driveId") != "shared-one" || q.Get("includeItemsFromAllDrives") != "true" || q.Get("supportsAllDrives") != "true" || !strings.Contains(q.Get("q"), "'shared-one' in parents") || !strings.Contains(q.Get("q"), "trashed = false") || !strings.Contains(q.Get("q"), driveFolderMIME) {
				t.Fatal(q)
			}
			good := browserFolder("f1", "Одинаковые имена", "shared-one", "shared-one", true)
			return 200, `{"files":[` + strings.Join([]string{good, strings.Replace(good, "\"f1\"", "\"f2\"", 1), strings.Replace(good, driveFolderMIME, "application/vnd.google-apps.shortcut", 1), strings.Replace(good, "\"trashed\":false", "\"trashed\":true", 1), browserFolder("foreign", "private", "other", "different", true)}, ",") + `]}`
		}
		t.Fatal("unexpected browse path", r.URL.Path)
		return 500, ""
	})
	roots, err := d.ListFolders(t.Context(), c, "", "older/token+1")
	if err != nil || len(roots.Folders) != 1 || roots.Folders[0].ID != "shared-one" || roots.Folders[0].Name != "Рабочий диск" || roots.NextCursor != "continue=" {
		t.Fatal(roots, err)
	}
	page, err := d.ListFolders(t.Context(), c, roots.Folders[0].ID, "")
	if err != nil || len(page.Folders) != 2 || page.Folders[0].ID == page.Folders[1].ID || calls != 3 {
		t.Fatal(page, calls, err)
	}
}
func TestGoogleBrowserCreatesFolderUnderVerifiedParent(t *testing.T) {
	const name = "Архив 2026"
	calls := 0
	d, c := googleBrowserFixture(t, "drive", func(r *http.Request) (int, string) {
		calls++
		if r.URL.Query().Get("supportsAllDrives") != "true" {
			t.Fatal("missing shared drive support")
		}
		if r.Method == "GET" && r.URL.Path == "/drive/v3/files/parent" {
			return 200, browserFolder("parent", "Папка", "drive", "drive", true)
		}
		var body struct {
			Name, MimeType string
			Parents        []string
		}
		if r.Method != "POST" || r.URL.Path != "/drive/v3/files" || json.NewDecoder(r.Body).Decode(&body) != nil || body.Name != name || body.MimeType != driveFolderMIME || len(body.Parents) != 1 || body.Parents[0] != "parent" {
			t.Fatal("invalid folder creation request")
		}
		return 200, browserFolder("created", name, "parent", "drive", true)
	})
	got, err := d.CreateFolder(t.Context(), c, "parent", name)
	if err != nil || got.ID != "created" || got.Name != name || calls != 2 {
		t.Fatal(got, err, calls)
	}
}
func TestGoogleBrowserChecksBoundaryBeforeMutating(t *testing.T) {
	for _, tc := range []struct {
		name, parent string
		want         error
	}{
		{"personal", browserFolder("p", "folder", "x", "", true), storage.ErrNotFound},
		{"trashed", strings.Replace(browserFolder("p", "folder", "x", "d", true), "\"trashed\":false", "\"trashed\":true", 1), storage.ErrNotFound},
		{"shortcut", strings.Replace(browserFolder("p", "folder", "x", "d", true), driveFolderMIME, "application/vnd.google-apps.shortcut", 1), storage.ErrNotFound},
		{"read only", browserFolder("p", "folder", "x", "d", false), storage.ErrProviderDenied},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d, c := googleBrowserFixture(t, "drive", func(r *http.Request) (int, string) {
				if r.Method != "GET" {
					t.Fatal("created in disallowed parent")
				}
				return 200, tc.parent
			})
			if _, err := d.CreateFolder(t.Context(), c, "p", "x"); !errors.Is(err, tc.want) {
				t.Fatal(err)
			}
		})
	}
	d, c := googleBrowserFixture(t, "", func(*http.Request) (int, string) { t.Fatal("invalid input reached provider"); return 0, "" })
	for _, p := range []string{"", "root", "appDataFolder", "two/parts"} {
		if _, err := d.CreateFolder(t.Context(), c, p, "valid"); !errors.Is(err, storage.ErrInvalid) {
			t.Fatal(p, err)
		}
	}
	for _, collection := range []string{"@shared-with-me", "@shared-drives"} {
		if _, err := d.ListFolders(t.Context(), c, collection, ""); !errors.Is(err, storage.ErrInvalid) {
			t.Fatal("service account accepted an OAuth-only selector", err)
		}
	}
	if _, err := d.CreateFolder(t.Context(), c, "p", "a/b"); !errors.Is(err, storage.ErrInvalid) {
		t.Fatal(err)
	}
	if _, err := d.ListFolders(t.Context(), c, "", strings.Repeat("x", 4097)); !errors.Is(err, storage.ErrInvalid) {
		t.Fatal(err)
	}
	c.Options["root_folder_id"] = "already-picked"
	if _, err := d.ListFolders(t.Context(), c, "", ""); !errors.Is(err, storage.ErrInvalid) {
		t.Fatal(err)
	}
}
func TestGoogleBrowserMapsProviderFailures(t *testing.T) {
	for _, tc := range []struct {
		code int
		want error
	}{{401, storage.ErrProviderDenied}, {403, storage.ErrProviderDenied}, {404, storage.ErrNotFound}, {429, storage.ErrUnavailable}, {500, storage.ErrUnavailable}, {400, storage.ErrInvalid}} {
		d, c := googleBrowserFixture(t, "drive.readonly", func(*http.Request) (int, string) { return tc.code, "private provider error" })
		page, err := d.ListFolders(t.Context(), c, "unknown", "")
		if !errors.Is(err, tc.want) || len(page.Folders) != 0 || strings.Contains(err.Error(), "private") {
			t.Fatal(tc.code, page, err)
		}
	}
}

func TestGoogleBrowserAcceptsEmptyPagesAndRejectsIncompleteListings(t *testing.T) {
	for _, tc := range []struct {
		name, body, next string
		want             error
	}{
		{"empty", `{"drives":[]}`, "", nil},
		{"empty page with continuation", `{"nextPageToken":"next"}`, "next", nil},
		{"invalid list data", `{"drives":{}}`, "", storage.ErrUnavailable},
		{"incomplete", `{"incompleteSearch":true,"drives":[]}`, "", storage.ErrUnavailable},
		{"repeated cursor", `{"drives":[],"nextPageToken":"prior"}`, "", storage.ErrUnavailable},
	} {
		t.Run(tc.name, func(t *testing.T) {
			d, c := googleBrowserFixture(t, "drive.readonly", func(*http.Request) (int, string) { return 200, tc.body })
			page, err := d.ListFolders(t.Context(), c, "", "prior")
			if !errors.Is(err, tc.want) || len(page.Folders) != 0 || page.NextCursor != tc.next || (err == nil && page.Folders == nil) {
				t.Fatal(page, err)
			}
		})
	}
}

func TestGoogleBrowserDoesNotRetryAmbiguousCreateOrExposeQuotaDetails(t *testing.T) {
	for _, tc := range []struct {
		code int
		body string
	}{
		{503, `private diagnostic detail`},
		{403, `{"error":{"errors":[{"reason":"userRateLimitExceeded","message":"private diagnostic detail"}]}}`},
	} {
		calls := 0
		d, c := googleBrowserFixture(t, "drive", func(r *http.Request) (int, string) {
			if r.Method == "GET" {
				return 200, browserFolder("parent", "p", "d", "d", true)
			}
			calls++
			return tc.code, tc.body
		})
		item, err := d.CreateFolder(t.Context(), c, "parent", "x")
		if !errors.Is(err, storage.ErrUnavailable) || strings.Contains(err.Error(), "private") || item.ID != "" || calls != 1 {
			t.Fatal(tc.code, item, err, calls)
		}
	}
}

func TestGoogleBrowserRejectsRevokedCredentialsBeforeListing(t *testing.T) {
	d, c := googleBrowserFixture(t, "drive.readonly", func(*http.Request) (int, string) {
		t.Fatal("provider data fetched after a rejected token")
		return 0, ""
	})
	d.transport = roundTripFunc(func(r *http.Request) (*http.Response, error) {
		if r.URL.String() != googleTokenEndpoint {
			t.Fatal("provider data fetched after a rejected token")
		}
		return &http.Response{StatusCode: 400, Body: io.NopCloser(strings.NewReader(`{"error":"invalid_grant","error_description":"private diagnostic"}`)), Header: http.Header{"Content-Type": []string{"application/json"}}, Request: r}, nil
	})
	_, err := d.ListFolders(t.Context(), c, "", "")
	if !errors.Is(err, storage.ErrProviderDenied) || strings.Contains(err.Error(), "private") {
		t.Fatal(err)
	}
}

func TestGoogleTokensReuseAndRefresh(t *testing.T) {
	exchanges := 0
	d := &GoogleDrive{transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		status, body := 401, "{}"
		if r.URL.Host == "oauth2.googleapis.com" {
			exchanges++
			status, body = 200, `{"access_token":"synthetic","token_type":"Bearer","expires_in":3600}`
		}
		return &http.Response{StatusCode: status, Body: io.NopCloser(strings.NewReader(body)), Header: http.Header{"Content-Type": []string{"application/json"}}, Request: r}, nil
	})}
	c := storage.Config{Type: "google_drive", Options: googleOptions(t)}
	get := func(ctx context.Context, scope string, want int) googleClient {
		t.Helper()
		client, err := d.newGoogleClient(ctx, c, scope)
		if err != nil || exchanges != want {
			t.Fatalf("scope %q: exchanges %d, want %d, err %v", scope, exchanges, want, err)
		}
		return client
	}
	ctx, cancel := context.WithCancel(t.Context())
	get(ctx, "drive.readonly", 1)
	cancel()
	client := get(t.Context(), "drive.readonly", 1)
	if _, err := client.get(t.Context(), driveFiles, nil); !errors.Is(err, storage.ErrProviderDenied) {
		t.Fatal(err)
	}
	client = get(t.Context(), "drive.readonly", 2)
	client.token.Expiry = time.Now().Add(-time.Hour)
	get(t.Context(), "drive.readonly", 3)
	get(t.Context(), "drive", 4)
	c.Root = "other"
	get(t.Context(), "drive", 5)
	c.Options = googleOptions(t)
	get(t.Context(), "drive", 6)
}
