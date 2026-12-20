package postgres

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"testing"
	"testing/fstest"
	"time"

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

func wideGrantSource(t *testing.T) []byte {
	t.Helper()
	fields := map[string]any{}
	for i := range 300 {
		fields[fmt.Sprintf("field%d", i)] = map[string]string{"type": "short_text"}
	}
	source, err := json.Marshal(map[string]any{"fields": fields})
	if err != nil {
		t.Fatal(err)
	}
	return source
}

// Changing one grant must not run schema installation or reprocess business
// rows. Count the SQL of the real compiler, publisher and activation path,
// excluding the reads used to verify each newly effective permission.
func TestObjectACLPublicationCost(t *testing.T) {
	ctx := t.Context()
	f, pool, admin := aclRecordFixture(t, fstest.MapFS{"definition/objects/Batch.json": {Data: wideGrantSource(t)}})
	user := discussionMember(t, f, admin, "sales@example.com")
	role := fCreate(t, f, admin, "Role", map[string]any{"key": "sales", "name": "Sales", "users": []any{map[string]any{"id": user.SubjectID}}})
	for _, name := range []string{"First", "Second"} {
		fCreate(t, f, admin, "Batch", map[string]any{"name": name, "field42": "cost"})
	}
	reader, tr := costReader(t, f.RecordRepository, pool)
	f.service = &Service{sessionPool: reader.pool}
	f.RecordRepository = f.service.Records(func() *metadata.Catalog { return f.catalog })
	policy := records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}}
	if err := f.publishACL(ctx, admin, "Batch", policy); err != nil {
		t.Fatal(err)
	}
	measureGrantPublication(t, tr, func(i int) error {
		policy.Grants[0].FieldAccess = grantException(i)
		return f.publishACL(ctx, admin, "Batch", policy)
	}, func(i int) {
		page, err := f.Query(ctx, user, "Batch", records.Query{Fields: []string{"name", "field42"}})
		if err != nil || len(page.Items) != 2 {
			t.Fatal(page, err)
		}
		for _, row := range page.Items {
			value, seen := row.Values["field42"]
			if seen != (i%2 != 0) || seen && value != "cost" || row.Values["name"] == nil {
				t.Fatal("stale field access", i, row)
			}
		}
	})
}

func grantException(i int) map[string]metadata.AccessLevel {
	if i%2 == 0 {
		return map[string]metadata.AccessLevel{"field42": metadata.AccessOwn}
	}
	return nil
}

func measureGrantPublication(t *testing.T, tr *pageCostTrace, publish func(int) error, verify func(int)) {
	t.Helper()
	n := 2
	if os.Getenv("MPCRM_TEST_WIDE_QUERIES") == "1" {
		n = 20
	}
	times := make([]time.Duration, n)
	var queries int64
	var allocated uint64
	for i := range n {
		tr.n.Store(0)
		var before, after runtime.MemStats
		runtime.ReadMemStats(&before)
		start := time.Now()
		if err := publish(i); err != nil {
			t.Fatal(err)
		}
		times[i] = time.Since(start)
		runtime.ReadMemStats(&after)
		queries += tr.n.Load()
		allocated += after.TotalAlloc - before.TotalAlloc
		verify(i)
	}
	slices.Sort(times)
	t.Logf("publications=%d p50=%s p95=%s SQL/op=%.1f allocated B/op=%d", n, times[(n-1)/2], times[(95*n-1)/100], float64(queries)/float64(n), allocated/uint64(n))
	if queries > 50*int64(n) {
		t.Fatal("one field grant triggered full catalog work")
	}
}

func addPolicyEditorRole(t *testing.T, f *planFixture) records.Row {
	t.Helper()
	repo := f.repo.WithRolePublication(f.catalog.PublishPendingRoles)
	role := fCreate(t, repo, f.actor, "Role", map[string]any{"key": "sales", "name": "Sales"})
	policy, _ := f.catalog.Snapshot().ObjectACL("Invoice")
	policy.Grants = append(policy.Grants, records.RoleGrant{RoleID: role.ID, Action: "read", Scope: "all"})
	if err := f.catalog.SubmitACL(t.Context(), f.actor, "Invoice", f.catalog.Snapshot().Digest(), policy); err != nil {
		t.Fatal(err)
	}
	f.base = f.catalog.Snapshot().Digest()
	return role
}

// Exercise the web publisher, including source versions, journal and restart.
func TestObjectACLManagerCost(t *testing.T) {
	ctx := t.Context()
	f := schemaPlanFixture(t)
	role := addPolicyEditorRole(t, f)
	reader, tr := costReader(t, f.repo, f.db.sessionPool)
	f.db = &Service{sessionPool: reader.pool}
	f.launch(t)
	revision, err := f.catalog.SubmitAs(ctx, f.actor, f.base, map[string]json.RawMessage{"Batch": wideGrantSource(t)})
	if err != nil {
		t.Fatal(err)
	}
	policy, _ := f.catalog.Snapshot().ObjectACL("Batch")
	policy.Grants = append(policy.Grants, records.RoleGrant{RoleID: role.ID, Action: "read", Scope: "all"})
	if err := f.catalog.SubmitACL(ctx, f.actor, "Batch", revision, policy); err != nil {
		t.Fatal(err)
	}
	revision = f.catalog.Snapshot().Digest()
	policy, _ = f.catalog.Snapshot().ObjectACL("Batch")
	read := slices.IndexFunc(policy.Grants, func(g records.RoleGrant) bool { return g.RoleID == role.ID && g.Action == "read" && g.Scope == "all" })
	if read < 0 {
		t.Fatal("missing initial read grant")
	}
	before := f.catalog.Snapshot().SourceFiles()
	measureGrantPublication(t, tr, func(i int) error {
		policy.Grants[read].FieldAccess = grantException(i)
		return f.catalog.SubmitACL(ctx, f.actor, "Batch", revision, policy)
	}, func(i int) {
		next := f.catalog.Snapshot()
		if revision == next.Digest() {
			t.Fatal("grant change did not advance publication")
		}
		revision = next.Digest()
		current, _ := next.ObjectACL("Batch")
		if !maps.Equal(current.Grants[read].FieldAccess, grantException(i)) {
			t.Fatal("wrong field access after publication", i)
		}
	})
	after := f.catalog.Snapshot().SourceFiles()
	for path, data := range before {
		if path != metadata.ObjectACLPath("Batch") && string(after[path]) != string(data) {
			t.Fatal("unrelated source changed", path)
		}
	}
	if err := f.catalog.LoadAccepted(ctx); err != nil || f.catalog.Snapshot().Digest() != revision {
		t.Fatal("cannot reload published grants", err)
	}
}

func TestObjectACLPublicationFences(t *testing.T) {
	ctx := t.Context()
	f := schemaPlanFixture(t)
	role := addPolicyEditorRole(t, f)
	revision := func() int64 {
		t.Helper()
		var rev int64
		if err := f.db.sessionPool.QueryRow(ctx, "SELECT acl_revision FROM "+accountRegistration+" WHERE singleton").Scan(&rev); err != nil {
			t.Fatal(err)
		}
		return rev
	}
	start := revision()
	c := f.catalog.Snapshot()
	policy, _ := c.ObjectACL("Invoice")
	denied := iam.Principal{SubjectID: records.NewID()}
	if err := f.catalog.SubmitACL(ctx, denied, "Invoice", f.base, policy); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("unauthorized equivalent grant", err)
	}
	if err := f.catalog.SubmitACL(ctx, f.actor, "Invoice", f.base, policy); err != nil || revision() != start {
		t.Fatal("equivalent grant changed revision", err)
	}
	file := filepath.Join(f.dir, metadata.ObjectACLPath("Invoice"))
	original, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	empty := policy
	empty.Grants = slices.DeleteFunc(slices.Clone(policy.Grants), func(g records.RoleGrant) bool { return g.RoleID == role.ID })
	if err := f.catalog.SubmitACL(ctx, denied, "Invoice", f.base, empty); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("unauthorized grant", err)
	}
	if data, err := os.ReadFile(file); err != nil || string(data) != string(original) || revision() != start {
		t.Fatal("failed authorization changed files or revision", err)
	}
	f.verify(t, f.base, false)
	f.enqueue(t, targetPlanObject)
	f.step(t)
	f.verify(t, f.base, true)
	if err := f.catalog.SubmitACL(ctx, f.actor, "Invoice", f.base, empty); err != nil {
		t.Fatal(err)
	}
	next := f.catalog.Snapshot().Digest()
	f.verify(t, next, false)
	if err := f.db.PublishObjectACL(ctx, c, f.base, f.actor, "Invoice"); !errors.Is(err, metadata.ErrRevisionConflict) {
		t.Fatal("stale database revision", err)
	}
	if err := f.catalog.SubmitACL(ctx, f.actor, "Invoice", next, policy); err != nil {
		t.Fatal(err)
	}
	f.verify(t, f.base, false)
	if revision() != start+2 {
		t.Fatal("restoring the initial grants reused an earlier authorization")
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
	f.RecordRepository = s.Records(snapshot).WithRolePublication(f.initializeRecordRoles)
	return f
}

// Repository fixtures exercise object permissions with both modules enabled.
func (f *aclFixture) initializeRecordRoles(ctx context.Context) error {
	pending, err := f.service.PendingRoleKeys(ctx)
	if err != nil || len(pending) == 0 {
		return err
	}
	roles, err := f.service.RoleKeys(ctx)
	if err != nil {
		return err
	}
	factory := resources.Factory()
	template := f.catalog.EmptyRoleDefinition()
	template.Admin["crm"]["read"] = true
	template.Admin["tasks"]["read"] = true
	source := map[string][]byte{}
	for name, file := range f.files {
		source[name] = file.Data
	}
	admin, _, err := f.catalog.SeedRoleResources(roles, slices.Sorted(maps.Keys(pending)), template, source)
	if err != nil {
		return err
	}
	files := maps.Clone(f.files)
	for _, name := range []string{"crm", "tasks"} {
		if admin[name] != nil {
			files["acl/admin/"+name+".json"] = &fstest.MapFile{Data: admin[name]}
		}
	}
	c, err := metadata.LoadWithRoleKeys(factory, files, roles)
	if err != nil {
		return err
	}
	if err = f.service.PublishCatalogExpected(ctx, c.WithInitializedRoles(pending, true), false, f.catalog.Digest()); err != nil {
		return err
	}
	f.catalog, f.files = c, files
	f.service.PrepareRecordModel(c)
	return nil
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
