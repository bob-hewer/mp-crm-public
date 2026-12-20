package app

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"strconv"
	"testing"
	"time"

	"mpcrm/internal/config"
)

// A remembered login exposes the session deadline on its cookie. Use a new
// browser so the session which submitted the change stays active throughout.
func (f settingsFixture) checkNewSession(ttl time.Duration) {
	t := f.browser.t
	t.Helper()
	b := f.browser
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	b.client = &http.Client{Jar: jar, Timeout: 10 * time.Second}
	var login map[string]any
	if err := json.Unmarshal(f.credentials, &login); err != nil {
		t.Fatal(err)
	}
	login["rememberMe"] = true
	body, err := json.Marshal(login)
	if err != nil {
		t.Fatal(err)
	}
	var token struct{ CSRFToken string }
	b.call("POST", "/api/web/iam/login/challenge", "", nil, 200, &token)
	start := time.Now().Add(ttl).Truncate(time.Second)
	headers := b.call("POST", "/api/web/iam/login", token.CSRFToken, body, 200, nil)
	for _, cookie := range (&http.Response{Header: headers}).Cookies() {
		if cookie.MaxAge >= 0 && !cookie.Expires.Before(start) && !cookie.Expires.After(time.Now().Add(ttl)) {
			return
		}
	}
	t.Fatalf("new fixed session did not expire after %v", ttl)
}

func (f settingsFixture) upload(size, want int) {
	t := f.browser.t
	t.Helper()
	const path = "/api/web/attachments?object=Asset&name=sample&field=files"
	req, err := http.NewRequestWithContext(f.browser.ctx, "POST", f.browser.base+path, bytes.NewReader(make([]byte, size)))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Origin", f.browser.origin)
	req.Header.Set("X-CSRF-Token", f.csrf)
	req.Header.Set("Content-Type", "application/octet-stream")
	resp, err := f.browser.client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != want {
		t.Fatalf("upload of %d bytes returned %d, want %d", size, resp.StatusCode, want)
	}
	if want == 201 {
		var receipt struct {
			ID   string
			Size int
		}
		if err := json.NewDecoder(resp.Body).Decode(&receipt); err != nil || receipt.ID == "" || receipt.Size != size {
			t.Fatal("missing exact upload receipt", err)
		}
	} else if _, err := io.Copy(io.Discard, resp.Body); err != nil {
		t.Fatal(err)
	}
}

func TestInstallationApplicationLimitsAcrossRestartAndReset(t *testing.T) {
	const (
		limit    = "MAX_UPLOAD_SIZE_MIB"
		lifetime = "SESSION_TTL_MINUTES"
		client   = "GOOGLE_OAUTH_CLIENT_ID"
		mib      = 1 << 20
	)
	t.Setenv(limit, "2")
	t.Setenv(lifetime, "37")
	t.Setenv("SESSION_SLIDING_EXPIRATION", "false")
	t.Setenv(client, "original")
	f := settingsServer(t)
	const manager = "/api/web/admin/metadata"
	var catalog struct{ Revision string }
	f.browser.call("GET", manager, "", nil, 200, &catalog)
	body := fmt.Sprintf(`{"revision":%q,"objects":{"Asset":{"fields":{"files":{"type":"attachments"}}}}}`, catalog.Revision)
	f.browser.call("POST", manager, f.csrf, []byte(body), 200, nil)

	check := func(revision, source, oauth string, ttl int, over int) {
		t.Helper()
		var rows []config.Variable
		if h := f.browser.call("GET", settingsURL, "", nil, 200, &rows); h.Get("ETag") != revision {
			t.Fatal("unexpected settings revision")
		}
		for _, row := range rows {
			if row.Name == client && row.Source == source && row.Value != nil && *row.Value == oauth {
				f.checkNewSession(time.Duration(ttl) * time.Minute)
				f.upload(mib-1, 201)
				f.upload(mib, 201)
				f.upload(mib+1, over)
				return
			}
		}
		t.Fatal("OAuth and limit settings were not applied together")
	}

	var problem struct {
		Issues []struct{ Field, Code string }
	}
	changes := map[string]string{client: "candidate", lifetime: "13", limit: "0"}
	f.change(changes, 400, &problem)
	if len(problem.Issues) != 1 || problem.Issues[0].Field != limit || problem.Issues[0].Code != "invalid_upload_limit" {
		t.Fatal("missing field diagnostic for invalid upload limit")
	}
	check(f.revision, "process", "original", 37, 201)
	changes[limit] = "1"
	var attempt struct{ Revision string }
	f.change(changes, 202, &attempt)
	f.waitForState("ready")
	f.change(map[string]string{lifetime: "66"}, 409, nil)
	f.revision = strconv.Quote(attempt.Revision)
	check(f.revision, "override", "candidate", 13, 413)
	f.reboot()
	check(f.revision, "override", "candidate", 13, 413)
	f.reset(client, lifetime, limit)
	after := f.browser.call("GET", settingsURL, "", nil, 200, nil).Get("ETag")
	if after == f.revision {
		t.Fatal("reset did not publish a new version")
	}
	check(after, "process", "original", 37, 201)
	f.reboot()
	check(after, "process", "original", 37, 201)
}
