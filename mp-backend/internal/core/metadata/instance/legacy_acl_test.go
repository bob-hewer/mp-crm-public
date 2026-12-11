package instance

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	core "mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/core/records"
	testmetadata "mpcrm/internal/testutil/metadata"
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
	start := func() *publication.Service {
		return publication.New(resources.Factory(), NewFiles(root, state), publication.Acceptance{Apply: publish,
			RoleKeys: func(context.Context) (map[string]string, error) {
				return map[string]string{"operators": "cadd6bd2-e9c2-4655-ae08-1ffbe776900d"}, nil
			},
			Current:   func(context.Context) (string, error) { return accepted, nil },
			LegacyACL: func(context.Context) (map[string]records.ObjectACL, error) { return policies, nil }}, nil)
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
	if _, err := os.Stat(filepath.Join(root, "acl", "objects", "User.json")); err != nil {
		t.Fatal(err)
	}
	if pending, err := hasObjectSave(state); err != nil || pending {
		t.Fatal("upgrade journal still pending", err)
	}
}

func TestLegacyACLDoesNotOverwriteConflictingInstanceFile(t *testing.T) {
	root, state := t.TempDir(), filepath.Join(t.TempDir(), "state")
	path := filepath.Join(root, "acl", "objects", "User.json")
	catalog, err := core.Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	before, err := catalog.ACLOverride("User", records.ObjectACL{Grants: []records.RoleGrant{}})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, before, 0600); err != nil {
		t.Fatal(err)
	}
	service := publication.New(resources.Factory(), NewFiles(root, state), publication.Acceptance{
		Apply: func(context.Context, *core.Catalog, bool, string) error {
			t.Fatal("started SQL cutover with conflicting sources")
			return nil
		},
		Current: func(context.Context) (string, error) { return strings.Repeat("a", 64), nil },
		LegacyACL: func(context.Context) (map[string]records.ObjectACL, error) {
			return map[string]records.ObjectACL{"User": {OwnerField: "createdBy", Grants: []records.RoleGrant{}}}, nil
		},
	}, nil)
	if err := service.Publish(t.Context()); err == nil || !strings.Contains(err.Error(), "acl/objects/User.json") {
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

func TestPublishMigratesFlatObjectACLFiles(t *testing.T) {
	const patch = `{"grants":{"00000000-0000-4000-8000-000000000002/read/all":null}}`
	for _, mode := range []string{"old only", "matching", "interrupted copy", "conflict", "symlink"} {
		t.Run(mode, func(t *testing.T) {
			dir, state := t.TempDir(), filepath.Join(t.TempDir(), "state")
			old := filepath.Join(dir, "acl", "User.json")
			next := filepath.Join(dir, "acl", "objects", "User.json")
			if err := os.MkdirAll(filepath.Dir(next), 0700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(old, []byte(patch), 0600); err != nil {
				t.Fatal(err)
			}
			switch mode {
			case "interrupted copy":
				if err := os.WriteFile(filepath.Join(filepath.Dir(next), ".mpcrm-acl-move-User.json"), []byte("partial"), 0600); err != nil {
					t.Fatal(err)
				}
			case "matching":
				if err := os.WriteFile(next, []byte(patch+"\n"), 0600); err != nil {
					t.Fatal(err)
				}
			case "conflict":
				if err := os.WriteFile(next, []byte(`{}`), 0600); err != nil {
					t.Fatal(err)
				}
				// Group sorts before User. A later conflict must be detected before any move.
				if err := os.WriteFile(filepath.Join(dir, "acl", "Group.json"), []byte(patch), 0600); err != nil {
					t.Fatal(err)
				}
			case "symlink":
				if err := os.Symlink("../User.json", next); err != nil {
					t.Fatal(err)
				}
			}
			var applied bool
			var accepted string
			s := newTestService(dir, state, func(_ context.Context, c *core.Catalog, _ bool, _ string) error {
				applied = true
				accepted = c.Digest()
				policy, ok := c.ObjectACL("User")
				if !ok {
					t.Fatal("missing carried over policy")
				}
				for _, g := range policy.Grants {
					if g.RoleID == core.GeneralRoleID && g.Action == "read" {
						t.Fatal("lost override during migration")
					}
				}
				return nil
			}, func(context.Context) (string, error) { return accepted, nil })
			err := s.Publish(t.Context())
			if mode == "conflict" || mode == "symlink" {
				if err == nil || applied {
					t.Fatalf("published conflicting or unsafe sources: %v", err)
				}
				if data, err := os.ReadFile(old); err != nil || string(data) != patch {
					t.Fatal("legacy file changed", err)
				}
				if mode == "conflict" {
					if data, err := os.ReadFile(next); err != nil || string(data) != "{}" {
						t.Fatal("overwrote conflict", err)
					}
					if _, err := os.Stat(filepath.Join(dir, "acl", "Group.json")); err != nil {
						t.Fatal("partial migration despite conflict", err)
					}
				}
				return
			}
			if err != nil || !applied {
				t.Fatal("could not publish migrated policy", err)
			}
			if _, err := os.Lstat(old); !errors.Is(err, os.ErrNotExist) {
				t.Fatal("retained duplicate source", err)
			}
			assertPublishedReadDenied(t, next)
			if err := s.Publish(t.Context()); err != nil {
				t.Fatal("repeat publication:", err)
			}
		})
	}
}

func TestPublishRecoversV2ACLJournalBeforeMovingFiles(t *testing.T) {
	dir, state := t.TempDir(), t.TempDir()
	if err := os.Chmod(state, 0700); err != nil {
		t.Fatal(err)
	}
	old := filepath.Join(dir, "acl", "User.json")
	next := filepath.Join(dir, "acl", "objects", "User.json")
	if err := os.Mkdir(filepath.Dir(old), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(old, []byte(`{}`), 0600); err != nil {
		t.Fatal(err)
	}
	src := []byte(`{"grants":{"00000000-0000-4000-8000-000000000002/read/all":null}}`)
	// This is an interrupted save from the previous binary, which staged ACLs under acl/.
	j := objectSaveJournal{Version: 2, Directory: dir, Base: baseSaveRevision, Next: newSaveRevision,
		Temporary: ".mpcrm-save-" + strings.Repeat("c", 64), ACL: map[string]objectSaveFile{"User": {Before: saveHash([]byte(`{}`)), Contents: src}}}
	data, err := json.Marshal(j)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(state, pendingObjectSave), append([]byte(saveHash(data)+"\n"), data...), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(filepath.Dir(old), j.Temporary), []byte("partial"), 0600); err != nil {
		t.Fatal(err)
	}
	accepted := newSaveRevision
	s := newTestService(dir, state, func(_ context.Context, c *core.Catalog, _ bool, _ string) error { accepted = c.Digest(); return nil }, func(context.Context) (string, error) { return accepted, nil })
	if err := s.Publish(t.Context()); err != nil {
		t.Fatal(err)
	}
	assertPublishedReadDenied(t, next)
	for _, file := range []string{old, filepath.Join(filepath.Dir(old), j.Temporary), filepath.Join(state, pendingObjectSave)} {
		if _, err := os.Lstat(file); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("left %s: %v", file, err)
		}
	}
}

// The recovered legacy UUID revocation must still suppress the factory grant
// after its file is normalized to the role key.
func assertPublishedReadDenied(t *testing.T, path string) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	general := testmetadata.InitialGeneralGrants()
	delete(general, "read")
	testmetadata.AssertObjectACL(t, raw, 1, general, nil)
}

func TestAcceptedSparseACLUpgradesOnceWithoutRestoringRevokedGrants(t *testing.T) {
	dir, state := t.TempDir(), filepath.Join(t.TempDir(), "state")
	const rel = "acl/objects/User.json"
	old := []byte(`{"FormatVersion":1,"RevisionVersion":7,"general":{"read":{"all":null}}}`)
	dst := filepath.Join(dir, rel)
	if err := os.MkdirAll(filepath.Dir(dst), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(dst, old, 0600); err != nil {
		t.Fatal(err)
	}
	compiled, err := core.Load(resources.Factory(), os.DirFS(dir))
	if err != nil {
		t.Fatal(err)
	}
	original := compiled.Digest()
	var migratedDigest string
	accepted := compiled.WithSourceFiles(map[string][]byte{rel: old})
	start := func() *publication.Service {
		return publication.New(resources.Factory(), NewFiles(dir, state), publication.Acceptance{
			Current: func(context.Context) (string, error) { return accepted.Digest(), nil },
			SourceFiles: func(context.Context) (string, map[string][]byte, error) {
				return accepted.Digest(), accepted.SourceFiles(), nil
			},
			Apply: func(_ context.Context, c *core.Catalog, _ bool, expected string) error {
				if expected != accepted.Digest() || c.Definitions().ACLDigest != compiled.Definitions().ACLDigest || c.Definitions().RoleDefinitionsDigest == "" || migratedDigest != "" && c.Digest() != migratedDigest {
					t.Fatalf("file migration changed authorization or lost its precondition: %s %s", c.Digest(), expected)
				}
				if migratedDigest == "" {
					migratedDigest = c.Digest()
					if migratedDigest == original {
						t.Fatal("materialized role definitions did not change publication fingerprint")
					}
				}
				accepted = c
				return nil
			},
		}, nil)
	}
	for range 2 {
		if err := start().Publish(t.Context()); err != nil {
			t.Fatal(err)
		}
		migrated, err := os.ReadFile(dst)
		if err != nil {
			t.Fatal(err)
		}
		grants := testmetadata.InitialGeneralGrants()
		delete(grants, "read")
		testmetadata.AssertObjectACL(t, migrated, 8, grants, nil)
		if string(accepted.SourceFiles()[rel]) != string(migrated) {
			t.Fatal("recovery snapshot does not match migrated source")
		}
	}
}
