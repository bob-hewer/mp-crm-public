package metadata

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	core "mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/resources"
)

func TestUpgradeCompletesStagedACLAfterLostCommitReply(t *testing.T) {
	root, state := t.TempDir(), filepath.Join(t.TempDir(), "state")
	ctx := t.Context()
	policy := records.ObjectACL{OwnerField: "createdBy", Grants: []records.RoleGrant{{RoleID: "cadd6bd2-e9c2-4655-ae08-1ffbe776900d", Action: "read", Scope: "all"}}}
	policies := map[string]records.ObjectACL{"User": policy}
	previous := strings.Repeat("a", 64)
	accepted := previous
	lost := errors.New("publication reply lost")
	publish := func(_ context.Context, c *core.Catalog, _ bool, base string) error {
		if policies == nil {
			if accepted != c.Digest() {
				t.Fatal("restart did not reproduce committed ACL")
			}
			return nil
		}
		if base != previous || base == c.Digest() {
			t.Fatal("cutover did not compare the previous publication")
		}
		accepted, policies = c.Digest(), nil
		return lost
	}
	start := func() *Service {
		service := NewService(root, state, publish, func(context.Context) (string, error) { return accepted, nil })
		service.LegacyACL = func(context.Context) (map[string]records.ObjectACL, error) { return policies, nil }
		return service
	}
	if err := start().Publish(ctx); !errors.Is(err, lost) {
		t.Fatalf("first publication: %v", err)
	}
	restarted := start()
	if err := restarted.Publish(ctx); err != nil {
		t.Fatal(err)
	}
	got, err := restarted.ObjectACL(ctx, "User")
	if err != nil || got.OwnerField != "createdBy" {
		t.Fatalf("lost imported policy: %#v %v", got, err)
	}
	if _, err := os.Stat(filepath.Join(root, "acl", "User.json")); err != nil {
		t.Fatal(err)
	}
	if pending, err := hasObjectSave(state); err != nil || pending {
		t.Fatal("upgrade journal still pending", err)
	}
}

func TestLegacyACLDoesNotOverwriteConflictingInstanceFile(t *testing.T) {
	root, state := t.TempDir(), filepath.Join(t.TempDir(), "state")
	path := filepath.Join(root, "acl", "User.json")
	catalog, err := core.Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	before, err := catalog.ACLOverride("User", records.ObjectACL{Grants: []records.RoleGrant{}})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, before, 0600); err != nil {
		t.Fatal(err)
	}
	service := NewService(root, state, func(context.Context, *core.Catalog, bool, string) error {
		t.Fatal("started SQL cutover with conflicting sources")
		return nil
	}, func(context.Context) (string, error) { return strings.Repeat("a", 64), nil })
	service.LegacyACL = func(context.Context) (map[string]records.ObjectACL, error) {
		return map[string]records.ObjectACL{"User": {OwnerField: "createdBy", Grants: []records.RoleGrant{}}}, nil
	}
	if err := service.Publish(t.Context()); err == nil || !strings.Contains(err.Error(), "acl/User.json") {
		t.Fatalf("expected actionable file conflict: %v", err)
	}
	after, err := os.ReadFile(path)
	if err != nil || string(after) != string(before) {
		t.Fatal("preexisting ACL changed", err)
	}
	if pending, err := hasObjectSave(state); err != nil || pending {
		t.Fatal("ambiguous migration staged", err)
	}
}
