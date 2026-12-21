package web

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"mpcrm/internal/core/storage"
	"mpcrm/internal/iam"
)

type oauthSessions struct{ testIAM }

func (s *oauthSessions) AuthenticateSession(ctx context.Context, token string) (iam.Session, error) {
	if token == "second" {
		token = "signed-in"
	}
	return s.testIAM.AuthenticateSession(ctx, token)
}

type oauthDrive struct {
	storage.Adapter
	kind      string
	ready     bool
	exchanges int
}

func (p *oauthDrive) Type() string     { return p.kind }
func (p *oauthDrive) OAuthReady() bool { return p.ready }
func (p *oauthDrive) OAuthURL(callback, state, verifier string) (string, error) {
	if len(verifier) < 43 || callback != origin+"/api/web/admin/storage/oauth/"+p.kind+"/callback" {
		return "", errors.New("wrong redirect")
	}
	return "https://provider.example/?state=" + state, nil
}
func (p *oauthDrive) ExchangeOAuth(_ context.Context, callback, code, verifier string) (storage.Config, error) {
	p.exchanges++
	if code != "sensitive-code" {
		return storage.Config{}, errors.New("provider-secret")
	}
	return storage.Config{OAuth: true, Type: p.Type(), Options: map[string]string{"refresh_token": "provider-secret"}}, nil
}
func (p *oauthDrive) PrepareOAuth(_ context.Context, c storage.Config, folder string, old *storage.Config) (storage.Config, error) {
	if old != nil || folder != "chosen" || c.Options["refresh_token"] != "provider-secret" {
		return storage.Config{}, storage.ErrInvalid
	}
	c.Options["root_folder_id"] = folder
	return c, nil
}

func TestStorageOAuthSessionReturnAndExplicitSave(t *testing.T) {
	for _, kind := range []string{"google_drive", "yandex_disk"} {
		t.Run(kind, func(t *testing.T) { checkStorageOAuthReturn(t, kind) })
	}
}

func checkStorageOAuthReturn(t *testing.T, kind string) {
	drive := &oauthDrive{kind: kind, ready: true}
	spy := new(folderSpy)
	allowed := true
	h := NewRouter(origin, Providers{Sessions: new(oauthSessions), Storage: spy, StorageFolders: spy,
		StorageOAuth: storage.NewOAuthFlows(origin, storage.NewAdapters(drive), nil),
		CanAccessResource: func(_ context.Context, p iam.Principal, d, r, action string) (bool, error) {
			return allowed && d == "admin" && r == "storage" && (action == "update" || action == "read"), nil
		}})
	const base = "/admin/storage/"
	cookie := func(token string) string { return h.cookie(sessionCookie, token).String() }
	post := func(action, body string, status int) *httptest.ResponseRecorder {
		t.Helper()
		w := call(h, "POST", base+action, body, "Cookie", cookie("signed-in"), "Origin", origin, "X-CSRF-Token", "session-csrf", "Content-Type", "application/json")
		if w.Code != status || strings.Contains(w.Body.String(), "provider-secret") || strings.Contains(w.Body.String(), "sensitive-code") {
			t.Fatalf("unexpected %s response %d", action, w.Code)
		}
		return w
	}
	start := func() string {
		w := post("oauth/start", `{"type":"`+kind+`","name":"Studio"}`, 200)
		var resp struct{ URL string }
		if json.Unmarshal(w.Body.Bytes(), &resp) != nil {
			t.Fatal("authorization URL")
		}
		u, err := url.Parse(resp.URL)
		if err != nil || u.Query().Get("state") == "" {
			t.Fatal("state missing")
		}
		return "oauth/" + kind + "/callback?state=" + u.Query().Get("state")
	}
	callback := func(path, session string) string {
		t.Helper()
		w := call(h, http.MethodGet, base+path, "", "Cookie", cookie(session))
		target := w.Header().Get("Location")
		const prefix = "/crm/storage-connections#oauth="
		if w.Code != 303 || w.Header().Get("Referrer-Policy") != "no-referrer" || !strings.HasPrefix(target, prefix) || strings.Contains(target, "sensitive-code") || strings.Contains(target, "provider-secret") {
			t.Fatal("unsafe provider return", w.Code)
		}
		return strings.TrimPrefix(target, prefix)
	}
	resume := func(key string) string { return `{"returnId":"` + key + `"}` }
	drive.ready = false
	if w := call(h, "GET", base+"oauth", "", "Cookie", cookie("signed-in")); w.Code != 200 || strings.TrimSpace(w.Body.String()) != "[]" {
		t.Fatal("offered a provider with no credentials")
	}
	post("oauth/start", `{"type":"`+kind+`"}`, 503)
	drive.ready = true
	if w := call(h, "GET", base+"oauth", "", "Cookie", cookie("signed-in")); w.Code != 200 || strings.TrimSpace(w.Body.String()) != `["`+kind+`"]` {
		t.Fatal("provider missing after setup")
	}
	cancelled := callback(start()+"&error=access_denied&error_description=provider-secret", "signed-in")
	if w := post("oauth/resume", resume(cancelled), 200); !strings.Contains(w.Body.String(), `"result":"cancelled"`) || drive.exchanges != 0 {
		t.Fatal("cancellation exchanged a code")
	}
	revoked := callback(start()+"&code=sensitive-code", "signed-in")
	allowed = false
	post("oauth/resume", resume(revoked), 403)
	allowed = true
	spy.denyInTransaction = true
	post("oauth/resume", resume(revoked), 403)
	spy.denyInTransaction = false
	if drive.exchanges != 0 {
		t.Fatal("exchange after permission loss")
	}
	failed := callback(start()+"&code=bad", "signed-in")
	if w := post("oauth/resume", resume(failed), 200); !strings.Contains(w.Body.String(), `"result":"failed"`) {
		t.Fatal("provider failure not reported")
	}
	drive.exchanges = 0
	state := start()
	if key := callback(state+"&code=sensitive-code", "second"); key != "failed" {
		t.Fatal("wrong session accepted")
	}
	key := callback(state+"&code=sensitive-code", "signed-in")
	if key == "failed" || callback(state+"&code=sensitive-code", "signed-in") != "failed" {
		t.Fatal("not a single-use return")
	}
	w := post("oauth/resume", resume(key), 200)
	var draft struct{ DraftID, Type, Name, Result string }
	if json.Unmarshal(w.Body.Bytes(), &draft) != nil || draft.DraftID == "" || draft.Name != "Studio" || draft.Result != "ready" || draft.Type != kind || drive.exchanges != 1 || spy.storageAdminSpy.config.Type != "" {
		t.Fatal("provider return did not restore an unsaved editor")
	}
	post("oauth/resume", resume(key), 400)
	draftBody := `{"draftId":"` + draft.DraftID + `"`
	post("folders/list", draftBody+"}", 200)
	if !spy.config.OAuth || spy.config.Options["refresh_token"] != "provider-secret" {
		t.Fatal("folder browser missing draft")
	}
	post("folders/list", draftBody+`,"type":"`+kind+`","options":{}}`, 400)
	// Yandex supports an explicitly selected empty root. Omitting the
	// selection altogether must not implicitly choose the entire disk.
	post("oauth/save", draftBody+`,"name":"Studio"}`, 400)
	post("oauth/save", draftBody+`,"name":""}`, 400)
	save := draftBody + `,"folder":"chosen","name":"Studio"}`
	allowed = false
	post("folders/list", draftBody+"}", 403)
	post("oauth/save", save, 403)
	allowed = true
	post("oauth/save", save, 204)
	post("oauth/save", save, 400)
	if spy.storageAdminSpy.config.Options["root_folder_id"] != "chosen" {
		t.Fatal("wrong folder saved")
	}
	extra := callback(start()+"&code=sensitive-code", "signed-in")
	if json.Unmarshal(post("oauth/resume", resume(extra), 200).Body.Bytes(), &draft) != nil {
		t.Fatal("missing second draft")
	}
	cancel := `{"draftId":"` + draft.DraftID + `"}`
	post("oauth/cancel", cancel, 204)
	post("folders/list", cancel, 400)
}
