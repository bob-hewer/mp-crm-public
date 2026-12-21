package config

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestOAuthInvalidBatchCannotPartiallyReplaceSettings(t *testing.T) {
	cleanEnvironment(t)
	dir := t.TempDir()
	writeFile(t, "settings", credentials+"GOOGLE_OAUTH_CLIENT_ID=original\nGOOGLE_OAUTH_CLIENT_SECRET=private\n")
	s, err := OpenSettings("settings", dir)
	if err != nil {
		t.Fatal(err)
	}
	revision, _ := s.Environment()
	for _, bad := range []Change{
		{Name: "ARBITRARY", Value: new("private")},
		{Name: "DB_PASSWORD", Value: new("private")},
		{Name: "GOOGLE_OAUTH_CLIENT_ID", Reset: true},
		{Name: "GOOGLE_OAUTH_CLIENT_SECRET", Value: new("invalid private")},
		{Name: "GOOGLE_OAUTH_CLIENT_SECRET", Value: new("")},
		{Name: "GOOGLE_OAUTH_CLIENT_SECRET", Value: new("private"), Reset: true},
		{Name: "GOOGLE_OAUTH_CLIENT_SECRET"},
	} {
		_, _, err := s.Save(revision, []Change{{Name: "GOOGLE_OAUTH_CLIENT_ID", Value: new("changed")}, bad})
		if err == nil || bytes.Contains([]byte(err.Error()), []byte("private")) {
			t.Fatalf("expected a safe validation failure for %s", bad.Name)
		}
		if id, secret, ready := s.OAuth("google"); !ready || id != "original" || secret != "private" {
			t.Fatal("partially published a rejected batch")
		}
	}
	if _, err := os.Stat(filepath.Join(dir, "settings")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("validation mutated installation state")
	}
	t.Setenv("GOOGLE_OAUTH_CLIENT_SECRET", "invalid private")
	if _, err := OpenSettings("settings", dir); err == nil || bytes.Contains([]byte(err.Error()), []byte("private")) {
		t.Fatal("startup must use the same safe validation")
	}
}

func TestSettingsDirectorySyncFailureKeepsAcceptedInputs(t *testing.T) {
	cleanEnvironment(t)
	writeFile(t, "settings", credentials+"GOOGLE_OAUTH_CLIENT_ID=original\nGOOGLE_OAUTH_CLIENT_SECRET=private\n")
	for _, mode := range []string{"first", "hot", "restart"} {
		t.Run(mode, func(t *testing.T) {
			dir := t.TempDir()
			open := func() *Settings {
				s, err := OpenSettings("settings", dir)
				if err != nil {
					t.Fatal(err)
				}
				return s
			}
			s := open()
			revision, _ := s.Environment()
			want := "original"
			if mode != "first" {
				want = "accepted"
				var err error
				revision, _, err = s.Save(revision, []Change{{Name: "GOOGLE_OAUTH_CLIENT_ID", Value: &want}})
				if err != nil {
					t.Fatal(err)
				}
			}
			failure := errors.New("directory sync failed")
			failOnce := func(target *Settings) {
				sync := target.syncDir
				target.syncDir = func(string) error {
					target.syncDir = sync
					return failure
				}
			}
			changes := []Change{{Name: "GOOGLE_OAUTH_CLIENT_ID", Value: new("candidate")}}
			if mode == "restart" {
				changes = append(changes, Change{Name: "SESSION_TTL_MINUTES", Value: new("42")})
				next, restart, err := s.Prepare(revision, changes)
				if err != nil || !restart {
					t.Fatal(err)
				}
				if err := s.Stage(revision, next); err != nil {
					t.Fatal(err)
				}
				failOnce(next)
				if err := next.Confirm(); !errors.Is(err, failure) {
					t.Fatal(err)
				}
				if err := s.Reject(next.revision, "settings_unavailable"); err != nil {
					t.Fatal(err)
				}
			} else {
				failOnce(s)
				if _, _, err := s.Save(revision, changes); !errors.Is(err, failure) {
					t.Fatal(err)
				}
			}
			for _, check := range []*Settings{s, open()} {
				if id, _, ready := check.OAuth("google"); !ready || id != want {
					t.Fatal("rejected client became active")
				}
			}
			if _, _, err := s.Save(revision, changes[:1]); err != nil {
				t.Fatal("could not retry the rejected change", err)
			}
		})
	}
}

func TestSettingsDirectorySyncFailurePreservesNewerWriter(t *testing.T) {
	cleanEnvironment(t)
	dir := t.TempDir()
	writeFile(t, "settings", credentials)
	open := func() *Settings {
		s, err := OpenSettings("settings", dir)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	s := open()
	old, _ := s.Environment()
	var latest string
	s.syncDir = func(string) error {
		other := open()
		rev, _ := other.Environment()
		var err error
		latest, _, err = other.Save(rev, []Change{{Name: "SESSION_IDLE_MINUTES", Value: new("30")}})
		if err != nil {
			t.Fatal(err)
		}
		return errors.New("directory sync failed")
	}
	_, _, err := s.Save(old, []Change{{Name: "SESSION_IDLE_MINUTES", Value: new("20")}})
	if !errors.Is(err, ErrSettingsRollback) || !errors.Is(err, ErrSettingsConflict) {
		t.Fatal("unconfirmed rollback must report the conflict", err)
	}
	if got, _ := open().Environment(); got != latest {
		t.Fatal("restoration overwrote a newer accepted revision")
	}
}

func TestOAuthConcurrentSavesPublishOneVersion(t *testing.T) {
	cleanEnvironment(t)
	dir := t.TempDir()
	writeFile(t, "settings", credentials)
	s, err := OpenSettings("settings", dir)
	if err != nil {
		t.Fatal(err)
	}
	revision, _ := s.Environment()
	results := make(chan error, 2)
	for _, id := range []string{"first", "second"} {
		go func() {
			_, _, err := s.Save(revision, []Change{{Name: "GOOGLE_OAUTH_CLIENT_ID", Value: &id},
				{Name: "GOOGLE_OAUTH_CLIENT_SECRET", Value: new(id + "-secret")}})
			results <- err
		}()
	}
	saved, conflicts := 0, 0
	for range 2 {
		if err := <-results; err == nil {
			saved++
		} else if errors.Is(err, ErrSettingsConflict) {
			conflicts++
		} else {
			t.Fatal(err)
		}
	}
	if saved != 1 || conflicts != 1 {
		t.Fatal("one concurrent edit must be rejected")
	}
	id, secret, ready := s.OAuth("google")
	if !ready || secret != id+"-secret" {
		t.Fatal("different versions were mixed")
	}
}

func TestOAuthMissingOrChangedKeyCannotOverwriteAcceptedSettings(t *testing.T) {
	cleanEnvironment(t)
	dir := t.TempDir()
	writeFile(t, "settings", credentials)
	s, err := OpenSettings("settings", dir)
	if err != nil {
		t.Fatal(err)
	}
	revision, _ := s.Environment()
	revision, _, err = s.Save(revision, []Change{{Name: "GOOGLE_OAUTH_CLIENT_ID", Value: new("published")}})
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "settings-key", "key")
	if err := os.Rename(path, path+".held"); err != nil {
		t.Fatal(err)
	}
	for _, replacement := range []bool{false, true} {
		if replacement {
			if err := os.WriteFile(path, bytes.Repeat([]byte("a"), 64), 0600); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := OpenSettings("settings", dir); err == nil {
			t.Fatal("accepted a missing or unrelated key at startup")
		}
		if _, _, err := s.Save(revision, []Change{{Name: "GOOGLE_OAUTH_CLIENT_SECRET", Value: new("private")}}); err == nil {
			t.Fatal("overwrote the accepted version without the original key")
		}
		if current, _ := s.Environment(); current != revision {
			t.Fatal("failed write changed active revision")
		}
	}
	if err := os.Rename(path+".held", path); err != nil {
		t.Fatal(err)
	}
	restored, err := OpenSettings("settings", dir)
	if err != nil {
		t.Fatal(err)
	}
	if current, _ := restored.Environment(); current != revision {
		t.Fatal("accepted version was lost after failed save")
	}
}

func TestSettingsSnapshotPreservesAcceptedInputsWithoutInterruptedRestart(t *testing.T) {
	cleanEnvironment(t)
	writeFile(t, "settings", credentials)
	source := t.TempDir()
	s, err := OpenSettings("settings", source)
	if err != nil {
		t.Fatal(err)
	}
	if snapshot, err := s.Snapshot(); err != nil || len(snapshot) != 0 {
		t.Fatal("a fresh installation should require no settings key")
	}
	initial, _ := s.Environment()
	revision, _, err := s.Save(initial, []Change{
		{Name: "GOOGLE_OAUTH_CLIENT_ID", Value: new("client")},
		{Name: "GOOGLE_OAUTH_CLIENT_SECRET", Value: new("accepted-secret")},
	})
	if err != nil {
		t.Fatal(err)
	}
	next, _, err := s.Prepare(revision, []Change{
		{Name: "WORKFLOW_HTTP_ORIGINS", Value: new("https://trial.example.org")},
	})
	if err != nil || s.Stage(revision, next) != nil {
		t.Fatal("cannot stage trial")
	}
	interrupted, err := OpenSettings("settings", source)
	if err != nil || interrupted.LastRestart().Failure != "interrupted" {
		t.Fatal("missing interrupted restart")
	}
	data, err := interrupted.Snapshot()
	if err != nil || len(data) == 0 || bytes.Contains(data, []byte("accepted-secret")) {
		t.Fatal("expected encrypted snapshot")
	}
	target := t.TempDir()
	for _, dir := range []string{"settings", "settings-key"} {
		if err := os.Mkdir(filepath.Join(target, dir), 0700); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(target, "settings", "accepted"), data, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(filepath.Join(source, "settings-key", "key"), filepath.Join(target, "settings-key", "key")); err != nil {
		t.Fatal(err)
	}
	if _, err := interrupted.Snapshot(); err == nil {
		t.Fatal("snapshot accepted a missing source key")
	}
	restored, err := OpenSettings("settings", target)
	if err != nil {
		t.Fatal(err)
	}
	if current, _ := restored.Environment(); current != revision || restored.LastRestart() != (Restart{}) ||
		len(restored.Current().WorkflowHTTPOrigins) != 0 {
		t.Fatal("snapshot carried the trial or changed the accepted revision")
	}
	if id, secret, ready := restored.OAuth("google"); !ready || id != "client" || secret != "accepted-secret" {
		t.Fatal("accepted settings lost")
	}
}

func TestOAuthSettingsReplaceAndResetAcrossRestarts(t *testing.T) {
	cleanEnvironment(t)
	dir := t.TempDir()
	const source = credentials + "GOOGLE_OAUTH_CLIENT_ID=file-id\nGOOGLE_OAUTH_CLIENT_SECRET=file-secret\nCOMPOSE_FILE=host.yaml\n"
	writeFile(t, ".env", source)
	t.Setenv("COMPOSE_PROJECT_NAME", "first")
	t.Setenv("GOOGLE_OAUTH_CLIENT_ID", "process-id")
	open := func() *Settings {
		t.Helper()
		s, err := OpenSettings(".env", dir)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	s := open()
	check := func(name, wantID, wantSecret string) {
		t.Helper()
		id, secret, ready := s.OAuth(name)
		if id != wantID || secret != wantSecret || ready != (wantID != "" && wantSecret != "") {
			t.Fatalf("wrong active credentials or readiness for %s", name)
		}
	}
	check("google", "process-id", "file-secret")
	check("yandex", "", "")
	if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
		t.Fatal("reading defaults must not initialize installation settings")
	}
	save := func(changes ...Change) {
		t.Helper()
		revision, _ := s.Environment()
		next, _, err := s.Save(revision, changes)
		if err != nil || next == "" || next == revision {
			t.Fatal("save must publish one new revision", err)
		}
		if current, err := os.ReadFile(".env"); err != nil || string(current) != source {
			t.Fatal("an application override or reset changed the source file")
		}
	}
	save(Change{Name: "GOOGLE_OAUTH_CLIENT_SECRET", Value: new("new-secret")},
		Change{Name: "YANDEX_OAUTH_CLIENT_ID", Value: new("other-id")},
		Change{Name: "YANDEX_OAUTH_CLIENT_SECRET", Value: new("other-secret")})
	check("google", "process-id", "new-secret")
	check("yandex", "other-id", "other-secret")
	save(Change{Name: "GOOGLE_OAUTH_CLIENT_ID", Value: new("new-id")})
	check("google", "new-id", "new-secret")
	accepted, err := os.ReadFile(filepath.Join(dir, "settings", "accepted"))
	if err != nil || len(accepted) == 0 || bytes.Contains(accepted, []byte("secret")) {
		t.Fatal("the accepted version must be encrypted")
	}
	if os.Getenv("GOOGLE_OAUTH_CLIENT_ID") != "process-id" {
		t.Fatal("application override changed the process environment")
	}
	// Changing only Compose inputs must not change the accepted settings
	// revision or invalidate the administrator's next edit.
	before, _ := s.Environment()
	t.Setenv("COMPOSE_PROJECT_NAME", "second")
	t.Setenv("COMPOSE_FILE", "other.yaml")
	s = open()
	if after, _ := s.Environment(); after != before {
		t.Fatal("deployment-only inputs changed the accepted application settings")
	}
	t.Setenv("GOOGLE_OAUTH_CLIENT_ID", "next-process-id")
	s = open()
	check("google", "new-id", "new-secret")
	check("yandex", "other-id", "other-secret")
	save(Change{Name: "GOOGLE_OAUTH_CLIENT_ID", Reset: true},
		Change{Name: "GOOGLE_OAUTH_CLIENT_SECRET", Reset: true},
		Change{Name: "YANDEX_OAUTH_CLIENT_SECRET", Reset: true})
	check("google", "next-process-id", "file-secret")
	check("yandex", "", "")
	s = open()
	check("google", "next-process-id", "file-secret")
	check("yandex", "", "")
}

func TestConnectionSettingsRejectInvalidValuesByName(t *testing.T) {
	cleanEnvironment(t)
	writeFile(t, "fixture.env", credentials)
	s, err := OpenSettings("fixture.env", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	revision, _ := s.Environment()
	for _, bad := range []struct{ name, value, code string }{
		{"DB_HOST", "postgres://private", "invalid_host"}, {"REDIS_HOST", "cache:6379", "invalid_host"},
		{"DB_PORT", "0", "invalid_port"}, {"REDIS_PORT", "65536", "invalid_port"},
		{"DB_NAME", "", "required"}, {"DB_USER", "", "required"},
		{"DB_PASSWORD", "", "required"}, {"REDIS_PASSWORD", "", "required"},
	} {
		_, _, err := s.Prepare(revision, []Change{{Name: bad.name, Value: &bad.value}})
		var invalid *InvalidSetting
		if !errors.As(err, &invalid) || invalid.Name != bad.name || invalid.Code != bad.code || bytes.Contains([]byte(err.Error()), []byte("private")) {
			t.Errorf("missing safe diagnostic for %s", bad.name)
		}
	}
}

func TestBundledDataServicesMatchAcceptedEndpoints(t *testing.T) {
	cleanEnvironment(t)
	writeFile(t, "settings", credentials+"DB_PORT=05433\nREDIS_PORT=6380\n")
	s, err := OpenSettings("settings", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if !s.BundledDataServices() {
		t.Fatal("original bundled data services not recognized")
	}
	revision, _ := s.Environment()
	for _, tc := range []struct {
		name, value string
		bundled     bool
	}{
		{"DB_NAME", "another", false}, {"DB_HOST", "another", false}, {"DB_PORT", "5432", false},
		{"REDIS_HOST", "another", false}, {"REDIS_PORT", "6379", false},
		{"DB_PORT", "5433", true}, {"DB_PASSWORD", "private", true}, {"REDIS_PASSWORD", "private", true},
	} {
		next, restart, err := s.Prepare(revision, []Change{{Name: tc.name, Value: &tc.value}})
		if err != nil || !restart || next.BundledDataServices() != tc.bundled {
			t.Errorf("wrong source selection for %s", tc.name)
		}
	}
}

func TestBrowserOriginReplacementKeepsDeploymentInputs(t *testing.T) {
	cleanEnvironment(t)
	writeFile(t, "settings", credentials+"HTTP_ENABLED=true\nMP_CRM_HOST=localhost\nHTTP_PORT=3444\nHTTP_TRUSTED_PROXY=proxy\nHTTP_TRUSTED_ORIGIN=\n")
	s, err := OpenSettings("settings", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	revision, _ := s.Environment()
	next, restart, err := s.Prepare(revision, []Change{{Name: "HTTP_TRUSTED_ORIGIN", Value: new("https://CRM.example:443")}})
	if err != nil || !restart || next.Current().HTTPTrustedOrigin != "https://crm.example" || next.Current().HTTPAddress != s.Current().HTTPAddress || next.Current().HTTPTrustedProxy != "proxy" {
		t.Fatal("expected only the public browser origin to change on restart", err)
	}
	id, rows := next.Environment()
	for _, row := range rows {
		if row.Name == "HTTP_TRUSTED_ORIGIN" && (row.Original == nil || row.Original.Source != "default" || *row.Original.Value != "http://localhost:3444") {
			t.Fatal("lost the derived source of the browser address")
		}
	}
	reset, restart, err := next.Prepare(id, []Change{{Name: "HTTP_TRUSTED_ORIGIN", Reset: true}})
	if err != nil || !restart || reset.Current().HTTPTrustedOrigin != "http://localhost:3444" {
		t.Fatal("expected the source address after reset", err)
	}
	for _, name := range []string{"HTTP_PORT", "MP_CRM_HOST", "HTTP_HOST", "HTTP_ENABLED", "XDG_RUNTIME_DIR", "XDG_STATE_HOME", "MPCRM_ENV_FILE", "SSL_CERT_FILE", "SSL_CERT_DIR", "STORAGE_DIR", "METADATA_DIR"} {
		if _, _, err := s.Prepare(revision, []Change{{Name: name, Value: new("1234")}}); !errors.Is(err, ErrInvalidChange) {
			t.Fatalf("unexpected deployment control %s", name)
		}
	}
}

func TestBrowserOriginRequiresUsableAddress(t *testing.T) {
	cleanEnvironment(t)
	writeFile(t, "settings", credentials+"HTTP_ENABLED=true\nHTTP_PORT=0\n")
	s, err := OpenSettings("settings", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	revision, _ := s.Environment()
	s, _, err = s.Prepare(revision, []Change{{Name: "HTTP_TRUSTED_ORIGIN", Value: new("https://crm.example")}})
	if err != nil {
		t.Fatal(err)
	}
	revision, _ = s.Environment()
	for _, value := range []*string{nil, new(""), new("http://127.1"), new("http://0177.0.0.1"), new("http://crm.example:65536"), new("https://private@crm.example"), new("https://crm.example/login")} {
		_, _, err := s.Prepare(revision, []Change{{Name: "HTTP_TRUSTED_ORIGIN", Value: value, Reset: value == nil}})
		var issue *InvalidSetting
		if !errors.As(err, &issue) || issue.Name != "HTTP_TRUSTED_ORIGIN" || issue.Code != "invalid_origin" || bytes.Contains([]byte(err.Error()), []byte("private")) {
			t.Error("expected a field issue without credentials", err)
		}
	}
}

func TestApplicationLimitsRejectInvalidBatchBeforeRestart(t *testing.T) {
	cleanEnvironment(t)
	writeFile(t, "settings", credentials+"GOOGLE_OAUTH_CLIENT_ID=original\nGOOGLE_OAUTH_CLIENT_SECRET=private\n")
	s, err := OpenSettings("settings", t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	revision, _ := s.Environment()
	for _, bad := range []struct{ name, value, code string }{
		{"MAX_UPLOAD_SIZE_MIB", "0", "invalid_upload_limit"},
		{"MAX_UPLOAD_SIZE_MIB", "8589934592", "invalid_upload_limit"},
		{"SESSION_TTL_MINUTES", "0", "invalid_session_ttl"},
		{"SESSION_TTL_MINUTES", "153722868", "invalid_session_ttl"},
		{"SESSION_IDLE_MINUTES", "-1", "invalid_session_idle"},
		{"SESSION_IDLE_MINUTES", "153722868", "invalid_session_idle"},
		{"SESSION_SLIDING_EXPIRATION", "1", "invalid_session_sliding"},
		{"LOGIN_ACCOUNT_ATTEMPTS", "0", "invalid_attempts"},
		{"LOGIN_IP_INITIAL_ATTEMPTS", "2147483648", "invalid_attempts"},
		{"LOGIN_IP_AFTER_HOUR_ATTEMPTS", "private", "invalid_attempts"},
		{"LOGIN_IP_AFTER_DAY_ATTEMPTS", "1.5", "invalid_attempts"},
	} {
		next, restart, err := s.Prepare(revision, []Change{
			{Name: "GOOGLE_OAUTH_CLIENT_ID", Value: new("changed")}, {Name: bad.name, Value: &bad.value},
		})
		var issue *InvalidSetting
		if !errors.As(err, &issue) || issue.Name != bad.name || issue.Code != bad.code || bytes.Contains([]byte(err.Error()), []byte("private")) {
			t.Errorf("missing safe field diagnostic for %s", bad.name)
		}
		if id, _, _ := s.OAuth("google"); next != nil || restart || id != "original" {
			t.Fatal("invalid mixed batch changed the working configuration")
		}
	}
}

func TestReservedIdleThresholdCanBeSavedWithoutRestartingServices(t *testing.T) {
	cleanEnvironment(t)
	const key = "SESSION_IDLE_MINUTES"
	dir := t.TempDir()
	writeFile(t, "settings", credentials+"SESSION_IDLE_MINUTES=23\n")
	s, err := OpenSettings("settings", dir)
	if err != nil {
		t.Fatal(err)
	}
	revision, _ := s.Environment()
	accepted, rows, err := s.Save(revision, []Change{{Name: key, Value: new("0")}})
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range rows {
		if row.Name != key {
			continue
		}
		if row.Apply != "live" || !row.Editable || row.Unit != "minutes" || row.Source != "override" ||
			*row.Value != "0" || *row.Default != "60" || row.Original == nil || row.Original.Source != "file" || *row.Original.Value != "23" {
			t.Fatal("missing reserved threshold and original source")
		}
		s, err = OpenSettings("settings", dir)
		if err != nil || s.Current().SessionIdleTimeout != 0 {
			t.Fatal("zero idle threshold was not retained", err)
		}
		if _, _, err := s.Save(accepted, []Change{{Name: key, Reset: true}}); err != nil || s.Current().SessionIdleTimeout.Minutes() != 23 {
			t.Fatal("reset did not restore file threshold", err)
		}
		return
	}
	t.Fatal("missing idle threshold")
}
