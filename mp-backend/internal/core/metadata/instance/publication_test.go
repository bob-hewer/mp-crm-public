package instance

import (
	"bytes"
	"context"
	"errors"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	core "mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	testmetadata "mpcrm/internal/testutil/metadata"
	"mpcrm/resources"
)

type aclSourceReads struct {
	*Files
	reads int
}

func (s *aclSourceReads) ReadSources(fn func(fs.FS) error) error {
	s.reads++
	return s.Files.ReadSources(fn)
}

func TestObjectACLPublicationReusesOnlyVerifiedInputs(t *testing.T) {
	dir, state, _, _ := saveFixture(t)
	src := &aclSourceReads{Files: NewFiles(dir, state)}
	var accepted string
	var files map[string][]byte
	commit := func(c *core.Catalog) {
		accepted, files = c.Digest(), c.SourceFiles()
	}
	roles := core.RoleKeys{"sales": "c2cdde57-9346-4375-bb8b-4aba605b3ce2"}
	db := publication.Acceptance{
		RoleKeys:    func(context.Context) (map[string]string, error) { return roles, nil },
		Verify:      func(context.Context, *core.Catalog) error { return nil },
		Current:     func(context.Context) (string, error) { return accepted, nil },
		SourceFiles: func(context.Context) (string, map[string][]byte, error) { return accepted, files, nil },
		Apply:       func(_ context.Context, c *core.Catalog, _ bool, _ string) error { commit(c); return nil },
		PublishObjectACL: func(_ context.Context, c *core.Catalog, _ string, _ iam.Principal, object string) error {
			if object != "Lead" {
				t.Fatal(object)
			}
			commit(c)
			return nil
		},
	}
	s := publication.New(resources.Factory(), src, db, nil)
	ctx := t.Context()
	if err := s.Publish(ctx); err != nil {
		t.Fatal(err)
	}
	original := s.Snapshot()
	before, _ := original.ObjectACL("Lead")
	previous := maps.Clone(files)
	edited := before
	edited.Grants = append(edited.Grants, records.RoleGrant{RoleID: roles["sales"], Action: "read", Scope: "own"})
	for _, policy := range []records.ObjectACL{edited, before} {
		src.reads = 0
		if err := s.SubmitACL(ctx, iam.Principal{}, "Lead", accepted, policy); err != nil {
			t.Fatal(err)
		}
		// Pin the input once and verify it again after capturing journal
		// preimages. Neither the old nor the next catalog needs a fresh load.
		if src.reads != 2 {
			t.Errorf("source passes = %d, want the initial read and journal check", src.reads)
		}
		fresh, err := core.LoadWithRoleKeys(resources.Factory(), os.DirFS(dir), roles)
		if err != nil || fresh.Digest() != accepted || s.Snapshot().Digest() != accepted {
			t.Fatal("restart would change the published permissions", err)
		}
		if old, _ := original.ObjectACL("Lead"); !reflect.DeepEqual(old, before) {
			t.Fatal("the previous reader's grants changed")
		}
		for name, data := range previous {
			if name != core.ObjectACLPath("Lead") && !bytes.Equal(data, files[name]) {
				t.Fatal("unrelated source was rewritten", name)
			}
		}
	}
	if accepted != original.Digest() {
		t.Fatal("reset diverged from the accepted catalog")
	}
	t.Run("mutable factory", func(t *testing.T) {
		factory := &struct{ fs.FS }{resources.Factory()}
		other := publication.New(factory, src, db, nil)
		if err := other.LoadAccepted(ctx); err != nil {
			t.Fatal(err)
		}
		factory.FS = os.DirFS(t.TempDir())
		if err := other.SubmitACL(ctx, iam.Principal{}, "Lead", accepted, edited); err == nil || accepted != original.Digest() {
			t.Fatal("factory change was ignored", err)
		}
	})
	for _, path := range []string{"unknown", "bad.txt", ".gitkeep", "definition/objects/Unpublished.json"} {
		t.Run(path, func(t *testing.T) {
			name := filepath.Join(dir, path)
			if path == "unknown" {
				if err := os.Mkdir(name, 0700); err != nil {
					t.Fatal(err)
				}
			} else if err := os.WriteFile(name, []byte(`{"fields":{"extra":{"type":"email"}}}`), 0600); err != nil {
				t.Fatal(err)
			}
			if err := s.SubmitACL(ctx, iam.Principal{}, "Lead", accepted, edited); err == nil || accepted != original.Digest() {
				t.Fatal("unpublished source drift was accepted", err)
			}
			if err := os.Remove(name); err != nil {
				t.Fatal(err)
			}
		})
	}
}

func TestApplyCleansManualProtectedOverrideOnlyAfterAcceptance(t *testing.T) {
	dir, state, obj, _ := saveFixture(t)
	accepted := ""
	var deny bool
	s := newTestService(dir, state, func(_ context.Context, c *core.Catalog, _ bool, _ string) error {
		if deny {
			return core.ErrRevisionConflict
		}
		accepted = c.Digest()
		return nil
	}, func(context.Context) (string, error) { return accepted, nil })
	if err := s.Publish(t.Context()); err != nil {
		t.Fatal(err)
	}
	first := accepted
	file := filepath.Join(obj, "User.json")
	raw := []byte(`{"fields":{"name":{"settings":{"label":"operator"}}}}`)
	if err := os.WriteFile(file, raw, 0600); err != nil {
		t.Fatal(err)
	}
	deny = true
	if err := s.Publish(t.Context()); !errors.Is(err, core.ErrRevisionConflict) {
		t.Fatal("unaccepted normalization:", err)
	}
	if got, err := os.ReadFile(file); err != nil || string(got) != string(raw) {
		t.Fatal("unaccepted apply rewrote protected input", err)
	}
	deny = false
	if err := s.Publish(t.Context()); err != nil {
		t.Fatal(err)
	}
	if accepted != first {
		t.Fatal("protected value changed the active catalog")
	}
	if _, err := os.Stat(file); !os.IsNotExist(err) {
		t.Fatal("protected override was retained", err)
	}
}

func TestACLWriteAndResetUsePublicationAndAuthorizeUnchangedRequest(t *testing.T) {
	f := newSubmitRecoveryFixture(t)
	p := iam.Principal{SubjectID: "00000000-0000-4000-8000-000000000001"}
	allow := true
	f.db.PublishObjectACL = func(ctx context.Context, c *core.Catalog, expected string, principal iam.Principal, key string) error {
		if principal.SubjectID != p.SubjectID || key != "Lead" || expected != f.accepted {
			t.Fatal("incorrect ACL publication inputs")
		}
		if !allow {
			return records.ErrForbidden
		}
		f.accepted = c.Digest()
		return nil
	}
	first, err := f.service.ObjectACL(t.Context(), "Lead")
	if err != nil {
		t.Fatal(err)
	}
	second, err := f.service.ObjectACL(t.Context(), "Lead")
	if err != nil || second.Revision != first.Revision || first.Revision == "" {
		t.Fatalf("editors did not read the same revision: %v", err)
	}
	baseline := first.ObjectACL
	policy := baseline
	// A role created after the last catalog publication can receive grants immediately.
	f.roleKeys["salesManager"] = "c2cdde57-9346-4375-bb8b-4aba605b3ce2"
	beforeSubmit := f.roleKeyReads
	policy.Grants = append(policy.Grants, records.RoleGrant{RoleID: "c2cdde57-9346-4375-bb8b-4aba605b3ce2", Action: "read", Scope: "all"})
	if err := f.service.SubmitACL(t.Context(), p, "Lead", first.Revision, policy); err != nil {
		t.Fatal(err)
	}
	if f.roleKeyReads != beforeSubmit+1 {
		t.Fatalf("role identity reads for one save = %d, want 1", f.roleKeyReads-beforeSubmit)
	}
	// A second editor tries to replace the first policy with their earlier copy.
	if err := f.service.SubmitACL(t.Context(), p, "Lead", second.Revision, second.ObjectACL); !errors.Is(err, core.ErrRevisionConflict) {
		t.Fatalf("stale policy replacement returned %v", err)
	}
	path := filepath.Join(f.files.directory, "acl", "objects", "Lead.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	testmetadata.AssertObjectACL(t, raw, 2, testmetadata.InitialGeneralGrants(), map[string]any{"salesManager": map[string]any{"read": map[string]any{"all": map[string]any{}}}})
	reads := f.roleKeyReads
	effective, err := f.service.ObjectACL(t.Context(), "Lead")
	if err != nil || f.roleKeyReads != reads {
		t.Fatalf("ordinary ACL read consulted role storage or failed: %v", err)
	}
	found := false
	for _, g := range effective.Grants {
		if g.RoleID == f.roleKeys["salesManager"] && g.Action == "read" && g.Scope == "all" {
			found = true
		}
	}
	if !found {
		t.Fatal("runtime permission did not retain the role UUID")
	}
	allow = false
	if err := f.service.SubmitACL(t.Context(), p, "Lead", f.service.Snapshot().Digest(), policy); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("unauthorized no-op acknowledged", err)
	}
	empty := baseline
	if err := f.service.SubmitACL(t.Context(), p, "Lead", f.service.Snapshot().Digest(), empty); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("unauthorized reset", err)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatal("unauthorized reset removed a file", err)
	}
	allow = true
	if err := f.service.SubmitACL(t.Context(), p, "Lead", f.service.Snapshot().Digest(), empty); err != nil {
		t.Fatal(err)
	}
	reset, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	testmetadata.AssertObjectACL(t, reset, 3, testmetadata.InitialGeneralGrants(), map[string]any{"salesManager": map[string]any{}})
	if err := f.service.SubmitACL(t.Context(), p, "Lead", f.service.Snapshot().Digest(), empty); err != nil {
		t.Fatal(err)
	}
	if after, err := os.ReadFile(path); err != nil || !bytes.Equal(after, reset) {
		t.Fatalf("no-op changed accepted ACL %s: %v", after, err)
	}
	if f.service.Snapshot().Digest() != f.base {
		t.Fatal("reset failed to restore effective policy")
	}
}

func TestDefiniteACLDenialCannotBeAcknowledgedAsLostCommit(t *testing.T) {
	f := newSubmitRecoveryFixture(t)
	base, _ := f.service.Snapshot().ObjectACL("Lead")
	f.roleKeys["salesManager"] = "c2cdde57-9346-4375-bb8b-4aba605b3ce2"
	base.Grants = append(base.Grants, records.RoleGrant{RoleID: "c2cdde57-9346-4375-bb8b-4aba605b3ce2", Action: "read", Scope: "all"})
	f.db.PublishObjectACL = func(ctx context.Context, c *core.Catalog, _ string, _ iam.Principal, _ string) error {
		// Another publisher committed the same state during this failed request.
		f.accepted = c.Digest()
		return records.ErrForbidden
	}
	if err := f.service.SubmitACL(t.Context(), iam.Principal{}, "Lead", f.base, base); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("a definitely denied request reported success", err)
	}
	raw, err := os.ReadFile(filepath.Join(f.files.directory, "acl", "objects", "Lead.json"))
	if err != nil {
		t.Fatal(err)
	}
	testmetadata.AssertObjectACL(t, raw, 1, testmetadata.InitialGeneralGrants(), nil)
}

func TestStaleUnchangedACLPutWithdrawsObsoleteCatalog(t *testing.T) {
	f := newSubmitRecoveryFixture(t)
	policy, _ := f.service.Snapshot().ObjectACL("Lead")
	f.db.PublishObjectACL = func(context.Context, *core.Catalog, string, iam.Principal, string) error {
		return core.ErrRevisionConflict
	}
	if err := f.service.SubmitACL(t.Context(), iam.Principal{}, "Lead", f.base, policy); !errors.Is(err, core.ErrRevisionConflict) {
		t.Fatal(err)
	}
	if f.service.Snapshot() != nil {
		t.Fatal("obsolete ACL remained available")
	}
}

func TestOperatorApplyWithdrawsCachedPolicyAfterUnconfirmedCommit(t *testing.T) {
	f := newSubmitRecoveryFixture(t)
	if err := os.WriteFile(filepath.Join(f.objectDir, "Lead.json"), f.documents["Lead"], 0600); err != nil {
		t.Fatal(err)
	}
	lost := errors.New("commit acknowledgement unavailable")
	f.db.Apply = func(_ context.Context, c *core.Catalog, _ bool, _ string) error {
		f.accepted = c.Digest()
		return lost
	}
	if err := f.service.Publish(t.Context()); !errors.Is(err, lost) {
		t.Fatal(err)
	}
	if f.service.Snapshot() != nil {
		t.Fatal("superseded catalog remained available to ACL readers")
	}
}
