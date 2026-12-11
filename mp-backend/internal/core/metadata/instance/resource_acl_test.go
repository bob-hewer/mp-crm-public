package instance

import (
	"context"
	"errors"
	"mpcrm/internal/core/access"
	"os"
	"path/filepath"
	"testing"

	core "mpcrm/internal/core/metadata"
)

func TestResourceACLApplyKeepsLastAcceptedPermissions(t *testing.T) {
	dir, state := t.TempDir(), filepath.Join(t.TempDir(), "state")
	var accepted string
	reject := false
	rejected := errors.New("resource role does not exist")
	service := newTestService(dir, state, func(_ context.Context, c *core.Catalog, _ bool, _ string) error {
		if reject {
			return rejected
		}
		accepted = c.Digest()
		return nil
	}, func(context.Context) (string, error) { return accepted, nil })
	if err := service.Publish(t.Context()); err != nil {
		t.Fatal(err)
	}
	base := service.Snapshot()
	general := map[string]bool{core.GeneralRoleID: true}
	const ns, resource, action = "files", "logs", "read"
	if base.AllowsResource(ns, resource, action, access.Membership{Roles: general}) {
		t.Fatal("General unexpectedly reads factory logs")
	}
	path := filepath.Join(dir, "acl", "files", "logs.json")
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	write := func(action string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(`{"grants":{"`+core.GeneralRoleID+`/`+action+`":{}}}`), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(path, []byte(`{"unknownRole":{"read":{}}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := service.Publish(t.Context()); err == nil || service.Snapshot() != base {
		t.Fatal("unresolved file ACL role replaced the accepted snapshot", err)
	}
	write("update")
	if err := service.Publish(t.Context()); err == nil || service.Snapshot() != base {
		t.Fatal("invalid action replaced active permissions", err)
	}
	write("read")
	reject = true
	if err := service.Publish(t.Context()); !errors.Is(err, rejected) || service.Snapshot() != base {
		t.Fatal("rejected publication replaced active permissions", err)
	}
	reject = false
	if err := service.Publish(t.Context()); err != nil {
		t.Fatal(err)
	}
	next := service.Snapshot()
	if !next.AllowsResource(ns, resource, action, access.Membership{Roles: general}) || next.Digest() == base.Digest() || accepted != next.Digest() {
		t.Fatal("accepted publication did not activate permission")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := service.Publish(t.Context()); err != nil {
		t.Fatal(err)
	}
	if service.Snapshot().Digest() != base.Digest() || service.Snapshot().AllowsResource(ns, resource, action, access.Membership{Roles: general}) {
		t.Fatal("removing custom failed to restore factory permissions")
	}
}
