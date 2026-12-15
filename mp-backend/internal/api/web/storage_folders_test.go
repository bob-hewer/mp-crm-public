package web

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/storage"
	"mpcrm/internal/iam"
)

type folderSpy struct {
	storageAdminSpy
	inTransaction    bool
	calls            int
	config           storage.Config
	parent, argument string
	providerErr      error
}

func (s *folderSpy) WithSettingsAccess(ctx context.Context, p access.Principal, action string, fn func(storage.Administration) error) error {
	s.inTransaction = true
	defer func() { s.inTransaction = false }()
	return s.storageAdminSpy.WithSettingsAccess(ctx, p, action, fn)
}

func (s *folderSpy) record(c storage.Config, parent, arg string) error {
	s.calls++
	s.config, s.parent, s.argument = c, parent, arg
	if s.inTransaction || len(s.settings) < s.calls || s.settings[len(s.settings)-1] != "update" {
		return errors.New("provider call before settings grant was checked and transaction released")
	}
	return s.providerErr
}
func (s *folderSpy) ListFolders(_ context.Context, c storage.Config, parent, cursor string) (storage.FolderPage, error) {
	if err := s.record(c, parent, cursor); err != nil {
		return storage.FolderPage{}, err
	}
	if cursor == "last" {
		return storage.FolderPage{}, nil
	}
	return storage.FolderPage{Folders: []storage.Folder{{ID: "folder-1", Name: "Invoices"}}, NextCursor: "next"}, nil
}
func (s *folderSpy) CreateFolder(_ context.Context, c storage.Config, parent, name string) (storage.Folder, error) {
	if err := s.record(c, parent, name); err != nil {
		return storage.Folder{}, err
	}
	return storage.Folder{ID: "folder-2", Name: name}, nil
}

func folderBrowser(t *testing.T, spy *folderSpy, update *bool) (*Router, []string) {
	t.Helper()
	h := NewRouter(origin, Providers{Sessions: new(testIAM), Storage: spy, StorageFolders: spy, CanAccessResource: func(_ context.Context, p iam.Principal, domain, resource, action string) (bool, error) {
		if p.SubjectID != "account" || domain != "admin" || resource != "storage" || action != "update" {
			t.Fatalf("unexpected folder permission %s/%s/%s", domain, resource, action)
		}
		return *update, nil
	}})
	return h, []string{"Cookie", h.cookie(sessionCookie, "signed-in").String(), "Origin", origin, "X-CSRF-Token", "session-csrf", "Content-Type", "application/json"}
}

func TestStorageFolderSetupSessionAndCurrentUpdateGrant(t *testing.T) {
	spy := new(folderSpy)
	update := true
	h, headers := folderBrowser(t, spy, &update)
	for _, op := range []string{"list", "create"} {
		path := "/admin/storage/folders/" + op
		body := `{"type":"yandex_disk","options":{"access_token":"draft-secret"}`
		if op == "create" {
			body += `,"name":"Invoices"`
		}
		body += "}"
		for _, tc := range []struct {
			h      []string
			status int
		}{
			{headers[2:], 401},
			{append(append([]string{}, headers[:2]...), headers[4:]...), 403},
			{append(append([]string{}, headers[:4]...), headers[6:]...), 403},
			{append(append([]string{}, headers...), "Authorization", "Bearer external"), 401},
		} {
			w := call(h, "POST", path, body, tc.h...)
			if w.Code != tc.status || spy.calls != 0 {
				t.Fatal(op, w.Code, spy.calls)
			}
		}
		update = false
		if w := call(h, "POST", path, body, headers...); w.Code != 403 || spy.calls != 0 {
			t.Fatal(op, w.Code, spy.calls)
		}
		update = true
		spy.denyInTransaction = true
		if w := call(h, "POST", path, body, headers...); w.Code != 403 || spy.calls != 0 {
			t.Fatal(op, w.Code, spy.calls)
		}
		spy.denyInTransaction = false
	}
}

func TestStorageFolderSetupUsesDraftOnlyAndReturnsPublicFields(t *testing.T) {
	spy := new(folderSpy)
	update := true
	h, headers := folderBrowser(t, spy, &update)
	const config = `"type":"yandex_disk","options":{"access_token":"draft-secret"}`
	post := func(op, extra string) *httptest.ResponseRecorder {
		t.Helper()
		w := call(h, http.MethodPost, "/admin/storage/folders/"+op, "{"+config+extra+"}", headers...)
		if strings.Contains(w.Body.String(), "draft-secret") || strings.Contains(w.Body.String(), "options") {
			t.Fatal("private provider input in response")
		}
		return w
	}
	if w := post("list", ""); w.Code != 200 || strings.TrimSpace(w.Body.String()) != `{"folders":[{"id":"folder-1","name":"Invoices"}],"nextCursor":"next"}` || spy.parent != "" || spy.argument != "" {
		t.Fatal(w.Code, w.Body, spy.parent, spy.argument)
	}
	if w := post("list", `,"parent":"folder-1","cursor":"last"`); w.Code != 200 || strings.TrimSpace(w.Body.String()) != `{"folders":[]}` || spy.parent != "folder-1" || spy.argument != "last" {
		t.Fatal(w.Code, w.Body, spy.parent, spy.argument)
	}
	if w := post("create", `,"parent":"folder-1","name":"November"`); w.Code != 201 || strings.TrimSpace(w.Body.String()) != `{"id":"folder-2","name":"November"}` || spy.parent != "folder-1" || spy.argument != "November" {
		t.Fatal(w.Code, w.Body, spy.parent, spy.argument)
	}
	if spy.config.Type != "yandex_disk" || spy.config.Options["access_token"] != "draft-secret" || spy.storageAdminSpy.config.Type != "" {
		t.Fatal("draft not delivered to folder browser or saved as connection")
	}
	for _, test := range []struct {
		err    error
		status int
		code   string
	}{
		{storage.ErrProviderDenied, 403, "provider_forbidden"}, {storage.ErrInvalid, 400, "invalid_storage"}, {storage.ErrNotFound, 404, "storage_not_found"}, {storage.ErrConflict, 409, "storage_conflict"}, {storage.ErrUnavailable, 503, "provider_unavailable"},
		{errors.New("draft-secret"), 503, "storage_unavailable"},
	} {
		spy.providerErr = fmt.Errorf("private provider message draft-secret: %w", test.err)
		if w := post("create", `,"name":"Invoices"`); w.Code != test.status || !strings.Contains(w.Body.String(), test.code) {
			t.Fatal(w.Code, w.Body)
		}
	}
}

func TestStorageFolderSetupRejectsAmbiguousInput(t *testing.T) {
	spy := new(folderSpy)
	update := true
	h, headers := folderBrowser(t, spy, &update)
	for _, test := range []struct {
		op, body string
		status   int
	}{
		{"list", `{"options":{}}`, 400}, {"list", `{"type":"drive"}`, 400}, {"list", `{"type":"drive","options":{},"root":"a"}`, 400},
		{"list", `{"type":"drive","options":{},"connectionId":"persisted"}`, 400}, {"list", `{"type":"drive","options":{},"name":"new"}`, 400},
		{"list", `{"type":"drive","options":{"token":null}}`, 400}, {"list", `{"type":"drive","options":{},"Parent":"x"}`, 400},
		{"list", `{"type":"drive","options":{"token":"x","token":"y"}}`, 400}, {"create", `{"type":"drive","options":{}}`, 400},
		{"create", `{"type":"drive","options":{},"name":"a","cursor":"x"}`, 400}, {"list?token=unsupported", `{"type":"drive","options":{}}`, 400},
		{"list", `{"type":"drive","options":{"token":"` + strings.Repeat("a", 64<<10) + `"}}`, 413},
	} {
		w := call(h, "POST", "/admin/storage/folders/"+test.op, test.body, headers...)
		if w.Code != test.status || spy.calls != 0 {
			t.Errorf("%s: got %d calls %d", test.op, w.Code, spy.calls)
		}
	}
}

func TestUnknownStorageFolderProviderIsRejectedAfterGrantCheck(t *testing.T) {
	spy := new(folderSpy)
	update := true
	h, headers := folderBrowser(t, spy, &update)
	h.storage.Folders = storage.NewAdapters()
	w := call(h, "POST", "/admin/storage/folders/list", `{"type":"unknown","options":{"token":"draft-secret"}}`, headers...)
	if w.Code != 400 || strings.TrimSpace(w.Body.String()) != `{"error":"invalid_storage"}` || len(spy.settings) != 1 || spy.settings[0] != "update" {
		t.Fatalf("unknown provider: %d %s, settings checks %v", w.Code, w.Body, spy.settings)
	}
}
