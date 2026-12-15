package web

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"testing"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
	"mpcrm/internal/iam"
)

type restoreSession struct{ testIAM }

func (s *restoreSession) AuthenticateSession(ctx context.Context, token string) (iam.Session, error) {
	session, err := s.testIAM.AuthenticateSession(ctx, token)
	if err == nil {
		session.Principal.SubjectID = transferRecord
	}
	return session, err
}

type restoreFixture struct {
	*configurationFixture
	failure error
}

func (f *configurationFixture) InspectRestore(_ context.Context, p iam.Principal, base string) error {
	if p.SubjectID != transferRecord || base != f.catalog.Digest() {
		return records.ErrInvalid
	}
	return nil
}

func (f *restoreFixture) RestoreArchive(_ context.Context, p iam.Principal, base string, plan *transfer.RestorePlan, apply bool) (string, error) {
	if p.SubjectID != transferRecord || base != f.catalog.Digest() || len(plan.Sections) != 3 {
		return "", records.ErrInvalid
	}
	if f.failure != nil {
		return "", f.failure
	}
	if apply {
		f.writes++
	} else {
		f.inspections++
	}
	plan.Warn("legacy_ui_palette")
	plan.Warn("legacy_ui_palette")
	return base, nil
}

func browserArchive(t *testing.T, extra string) string {
	t.Helper()
	var body bytes.Buffer
	writer := zip.NewWriter(&body)
	add := func(path, contents string) {
		member, err := writer.Create(path)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := member.Write([]byte(contents)); err != nil {
			t.Fatal(err)
		}
	}
	source := "29ad25c2-e6ad-4bfc-8bbb-ff392c936931"
	var entries []map[string]string
	for i, key := range []string{"access", "records:User", extra} {
		data := "{}"
		if key == "records:User" {
			data = fmt.Sprintf(`{"%[1]s":{"identity":{"id":"%[1]s","version":1},"values":{"record_id":"%[1]s","accountType":"human","isSystemAdministrator":true},"relations":{}}}`, source)
		}
		path := fmt.Sprintf("sections/%d", i)
		entries = append(entries, map[string]string{"key": key, "path": path, "sha256": fmt.Sprintf("%x", sha256.Sum256([]byte(data)))})
		add(path, data)
	}
	raw, err := json.Marshal(entries)
	if err != nil {
		t.Fatal(err)
	}
	add("manifest.json", `{"format":"MP_CRM","version":1,"entries":`+string(raw)+"}")
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	return body.String()
}

func TestLegacyImportBrowserRestore(t *testing.T) {
	rt, fixture := configurationRouter(t)
	rt.sessions = new(restoreSession)
	restore := &restoreFixture{configurationFixture: fixture}
	rt.metadataProvider = restore
	rt.isAdministrator = func(_ context.Context, p iam.Principal) (bool, error) {
		return fixture.admin && p.SubjectID == transferRecord, nil
	}
	rt.canAccessResource = func(_ context.Context, p iam.Principal, ns, resource, action string) (bool, error) {
		return fixture.update && p.SubjectID == transferRecord && ns == "admin" && resource == "metadata" && action == "update", nil
	}
	post := func(op, data string, status int) string {
		t.Helper()
		cookie := rt.cookie(sessionCookie, "").Name + "=signed-in"
		w := call(rt, "POST", "/admin/imports/legacy/"+op, data, "Origin", origin, "Cookie", cookie, "X-CSRF-Token", "session-csrf", "Content-Type", "application/zip")
		if w.Code != status {
			t.Fatalf("%s returned %d, want %d: %s", op, w.Code, status, w.Body)
		}
		return w.Body.String()
	}
	archive := browserArchive(t, "records:Deal")
	unknown := browserArchive(t, "unrecognized")
	for data, want := range map[string]bool{archive: true, unknown: false} {
		var inventory struct {
			RestoreAvailable *bool    `json:"restoreAvailable"`
			Selected         []string `json:"selected"`
			Unsupported      []string `json:"unsupported"`
		}
		raw := post("sections", data, 200)
		if json.Unmarshal([]byte(raw), &inventory) != nil || inventory.RestoreAvailable == nil || *inventory.RestoreAvailable != want ||
			want && (!slices.Equal(inventory.Selected, []string{"records:Deal"}) || !slices.Equal(inventory.Unsupported, []string{"access", "records:User"})) {
			t.Fatal(raw)
		}
	}
	fixture.update = false
	post("preview?restore=true", archive, 403)
	fixture.update = true
	post("preview?restore=true", unknown, 400)
	for _, op := range []string{
		"sections?restore=true", "preview?restore=", "preview?restore=false", "preview?restore=1", "preview?restore=other",
		"preview?restore=true&restore=true", "preview?restore=true&section=records:Deal", "preview?restore=true&replace=" + transferRecord + ":" + records.NewID(),
		"preview?restore=true&digest=" + strings.Repeat("a", 64), "apply?restore=true", "apply?restore=true&digest=invalid",
	} {
		post(op, archive, 400)
	}
	var preview transfer.Review
	raw := post("preview?restore=true", archive, 200)
	var summary struct {
		Details []struct {
			Code  string
			Count int
		} `json:"warningDetails"`
	}
	if err := json.Unmarshal([]byte(raw), &summary); err != nil || len(summary.Details) != 1 ||
		summary.Details[0].Code != "legacy_ui_palette" || summary.Details[0].Count != 2 {
		t.Fatal("expected one warning code with two occurrences", raw)
	}
	if json.Unmarshal([]byte(raw), &preview) != nil || len(preview.Digest) != 64 || len(preview.Unsupported) != 0 ||
		!slices.Equal(preview.Selected, []string{"access", "records:Deal", "records:User"}) || !slices.Equal(preview.Warnings, []string{"legacy_ui_palette"}) {
		t.Fatal(raw)
	}
	apply := "apply?restore=true&digest=" + preview.Digest
	post(apply+"&digest="+preview.Digest, archive, 400)
	post(apply+"&section=records:Deal", archive, 400)
	conflict := func(op, data, code string) {
		t.Helper()
		if got := strings.TrimSpace(post(op, data, 409)); got != `{"error":"`+code+`"}` {
			t.Fatalf("want %s, got %s", code, got)
		}
	}
	conflict("apply?section=records:Deal&digest="+preview.Digest, archive, "import_conflict")
	conflict(apply, browserArchive(t, "settings"), "restore_preview_stale")
	for failure, code := range map[error]string{
		transfer.ErrRestoreTaskTrash:      "restore_task_trash",
		transfer.ErrRestoreNotEmpty:       "restore_not_empty",
		transfer.ErrRestoreAlreadyApplied: "restore_already_applied",
		metadata.ErrRevisionConflict:      "restore_preview_stale",
		records.ErrConflict:               "restore_conflict",
	} {
		restore.failure = fmt.Errorf("private source: %w", failure)
		conflict("preview?restore=true", archive, code)
		conflict(apply, archive, code)
	}
	restore.failure = nil
	if fixture.writes != 0 || fixture.inspections != 1 {
		t.Fatal("unconfirmed restore")
	}
	var receipt transfer.Review
	raw = post(apply, archive, 200)
	if json.Unmarshal([]byte(raw), &receipt) != nil || receipt.Digest != preview.Digest || !slices.Equal(receipt.Warnings, preview.Warnings) || fixture.writes != 1 || fixture.inspections != 1 {
		t.Fatal(raw)
	}
}
