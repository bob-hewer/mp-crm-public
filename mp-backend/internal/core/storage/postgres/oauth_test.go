package storagepg_test

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os/exec"
	"strings"
	"sync/atomic"
	"testing"

	storageadapter "mpcrm/internal/adapters/storage"
	"mpcrm/internal/core/storage"
	testmetadata "mpcrm/internal/testutil/metadata"
)

// The two users share the installation client. A new grant for the first
// account restores access to its folder after the old grant has been revoked.
type driveTransport struct{ revoked atomic.Bool }

func (d *driveTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	body := ""
	status := 200
	switch r.URL.Host + r.URL.Path {
	case "oauth2.googleapis.com/token":
		if r.FormValue("client_id") != "installation" || r.FormValue("client_secret") != "client-secret" {
			return nil, errors.New("wrong installation")
		}
		grant := r.FormValue("code")
		if grant == "" {
			grant = strings.TrimPrefix(r.FormValue("refresh_token"), "refresh-")
		}
		if grant == "first" && d.revoked.Load() {
			status = 400
			body = `{"error":"invalid_grant","error_description":"refresh-first"}`
		} else {
			body = fmt.Sprintf(`{"access_token":"access-%s","refresh_token":"refresh-%s","token_type":"Bearer","expires_in":3600,"scope":"https://www.googleapis.com/auth/drive"}`, grant, grant)
		}
	case "www.googleapis.com/drive/v3/about", "www.googleapis.com/drive/v3/files/one", "www.googleapis.com/drive/v3/files/two":
		grant := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer access-")
		account := "one"
		if grant == "second" {
			account = "two"
		}
		switch {
		case grant == "first" && d.revoked.Load():
			status = 401
			body = `{"error":"access-first"}`
		case strings.HasSuffix(r.URL.Path, "/about"):
			body = fmt.Sprintf(`{"user":{"permissionId":"id-%s"}}`, account)
		case strings.HasSuffix(r.URL.Path, "/"+account):
			body = fmt.Sprintf(`{"id":"%s","mimeType":"application/vnd.google-apps.folder","trashed":false,"capabilities":{"canListChildren":true,"canAddChildren":true}}`, account)
		default:
			status = 403
			body = `{}`
		}
	default:
		return nil, errors.New("unexpected provider request")
	}
	return &http.Response{StatusCode: status, Header: http.Header{"Content-Type": {"application/json"}}, Body: io.NopCloser(strings.NewReader(body)), Request: r}, nil
}

func TestGoogleDriveAccountsAcrossRestartAndRevocation(t *testing.T) {
	if _, err := exec.LookPath("rclone"); err != nil {
		t.Skip("requires rclone executable")
	}
	ctx := t.Context()
	pool := testmetadata.Database(t)
	key := bytes.Repeat([]byte{9}, 32)
	openTestJobs(t, pool)
	transport := new(driveTransport)
	original := http.DefaultTransport
	http.DefaultTransport = transport
	t.Cleanup(func() { http.DefaultTransport = original })
	var ids []string
	for launch := range 2 {
		provider := &storageadapter.GoogleDrive{OAuth: func(string) (string, string, bool) { return "installation", "client-secret", true }}
		adapters := storage.NewAdapters(&storageadapter.Local{}, provider)
		store, err := fixtureService(t, pool).OpenFileStore(ctx, key, adapters)
		if err != nil {
			t.Fatal(err)
		}
		files := storage.NewService(store, adapters, nil)
		flows := storage.NewOAuthFlows("https://crm.example", adapters, store.GetConnection)
		connect := connectProvider(t, flows, store, provider.Type())
		if launch == 0 {
			for _, pair := range [][2]string{{"first", "one"}, {"second", "two"}} {
				if err := connect(pair[0], pair[1], ""); err != nil {
					t.Fatal(err)
				}
			}
			list, err := store.ListConnections(ctx)
			raw, _ := json.Marshal(list)
			if err != nil || len(list) != 3 || bytes.Contains(raw, []byte("secret")) || bytes.Contains(raw, []byte("refresh-")) || bytes.Contains(raw, []byte("access-")) {
				t.Fatal("wrong catalog projection")
			}
			for _, c := range list {
				if c.OAuth {
					saved, err := store.GetConnection(ctx, c.ID)
					if err != nil {
						t.Fatal(err)
					}
					if saved.Config.Options["root_folder_id"] == "one" {
						ids = append([]string{c.ID}, ids...)
					} else {
						ids = append(ids, c.ID)
					}
				}
			}
		}
		if len(ids) != 2 {
			t.Fatal("not two independent connections")
		}
		check := func(first bool) {
			t.Helper()
			for index, id := range ids {
				if ok, err := files.ProbeConnection(ctx, id); err != nil || ok != (first || index == 1) {
					t.Fatal("wrong probe", index, err)
				}
			}
		}
		check(true)
		if launch == 1 {
			transport.revoked.Store(true)
			check(false)
			if err := connect("second", "", ids[0]); !errors.Is(err, storage.ErrConflict) {
				t.Fatal("changed the target account", err)
			}
			check(false)
			if err := connect("replacement", "", ids[0]); err != nil {
				t.Fatal(err)
			}
			check(true)
		}
	}
}

func connectProvider(t *testing.T, flows *storage.OAuthFlows, store storage.Administration, kind string) func(grant, folder, id string) error {
	ctx := t.Context()
	var session [32]byte
	return func(grant, folder, id string) error {
		t.Helper()
		name := "Reports"
		if id != "" {
			name = ""
		}
		target, err := flows.Start(session, kind, name, id)
		if err != nil {
			t.Fatal(err)
		}
		u, err := url.Parse(target)
		if err != nil {
			t.Fatal(err)
		}
		returned := flows.Return(session, kind, u.Query().Get("state"), grant, "")
		result, err := flows.Resume(ctx, session, returned)
		if err != nil || result.Result != "ready" {
			t.Fatal("failed to authorize", err)
		}
		return flows.Save(ctx, session, result.DraftID, name, folder, func(fn func(storage.Administration) error) error { return fn(store) })
	}
}
