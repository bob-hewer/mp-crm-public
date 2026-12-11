package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"testing"
	"testing/fstest"

	"github.com/jackc/pgx/v5/pgxpool"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/resources"
)

func TestNewInstallationHasNoSQLPolicyTables(t *testing.T) {
	_, pool, _ := recordFixture(t, nil)
	var policies, grants bool
	if err := pool.QueryRow(t.Context(), "SELECT to_regclass($1) IS NOT NULL,to_regclass($2) IS NOT NULL", aclObjects, aclGrants).Scan(&policies, &grants); err != nil || policies || grants {
		t.Fatal("fresh installation created SQL policy stores", policies, grants, err)
	}
}

// Use the real compiler, publisher and per-revision bindings when exercising
// changes to an object's file-backed policy in repository integration tests.
type aclFixture struct {
	*RecordRepository
	service *Service
	catalog *metadata.Catalog
	files   fstest.MapFS
}

func aclRecordFixture(t *testing.T, files fstest.MapFS) (*aclFixture, *pgxpool.Pool, iam.Principal) {
	t.Helper()
	r, pool, p := recordFixture(t, files)
	f := newACLFixture(&Service{sessionPool: pool}, r.snapshot(), files)
	return f, pool, p
}
func newACLFixture(s *Service, c *metadata.Catalog, files fstest.MapFS) *aclFixture {
	if files == nil {
		files = fstest.MapFS{}
	}
	f := &aclFixture{service: s, catalog: c, files: maps.Clone(files)}
	snapshot := func() *metadata.Catalog { return f.catalog }
	f.RecordRepository = s.Records(snapshot).WithRolePublication(fixtureRoleAcceptance(s, snapshot))
	return f
}
func (f *aclFixture) candidate(ctx context.Context, object string, p records.ObjectACL) (*metadata.Catalog, json.RawMessage, error) {
	factory := resources.Factory()
	keys, err := f.service.RoleKeys(ctx)
	if err != nil {
		return nil, nil, err
	}
	raw, err := f.catalog.ACLOverrideWithRoleKeys(object, p, keys)
	if err != nil {
		return nil, nil, err
	}
	c, err := metadata.LoadChangesWithRoleKeys(factory, f.files, nil, map[string]json.RawMessage{object: raw}, keys)
	return c, raw, err
}
func (f *aclFixture) publishACL(ctx context.Context, p iam.Principal, object string, policy records.ObjectACL) error {
	c, raw, err := f.candidate(ctx, object, policy)
	if err != nil {
		return err
	}
	if err = f.service.PublishObjectACL(ctx, c, f.catalog.Digest(), p, object); err != nil {
		return err
	}
	path := "acl/objects/" + object + ".json"
	if len(raw) == 0 {
		delete(f.files, path)
	} else {
		f.files[path] = &fstest.MapFile{Data: raw}
	}
	f.catalog = c
	f.service.PrepareRecordModel(c)
	return nil
}

func TestFilePublicationRejectsUnknownRoleBeforeAcceptingRevision(t *testing.T) {
	f, _, _ := aclRecordFixture(t, fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{}`)}})
	ctx := t.Context()
	// The source was decoded against a stale role directory. The publishing
	// transaction must still reject an identity that does not exist in storage.
	files := maps.Clone(f.files)
	files["acl/objects/Note.json"] = &fstest.MapFile{Data: []byte(`{"removed":{"read":{"all":{}}}}`)}
	c, err := metadata.LoadWithRoleKeys(resources.Factory(), files, metadata.RoleKeys{"removed": records.NewID()})
	if err != nil {
		t.Fatal(err)
	}
	if err = f.service.PublishCatalog(ctx, c, false); !errors.Is(err, metadata.ErrInvalidChange) {
		t.Fatal("missing role accepted in file-backed policy", err)
	}
	digest, err := f.service.CatalogPublication(ctx)
	if err != nil || digest != f.catalog.Digest() {
		t.Fatal("invalid grant changed the accepted revision", digest, err)
	}
}
