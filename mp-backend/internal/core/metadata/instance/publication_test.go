package instance

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"

	core "mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	testmetadata "mpcrm/internal/testutil/metadata"
)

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
