package postgres

import (
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"mpcrm/internal/core/jobs"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/instance"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	testmetadata "mpcrm/internal/testutil/metadata"
	"mpcrm/resources"
)

const initialPlanObject = `{"fields":{"qty":{"type":"integer"},"cost":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"{qty} * 2"}}}}}`
const targetPlanObject = `{"settings":{"indexes":{"fields":[{"field":"qty"},{"field":"name","dedup":true}]}},"fields":{"qty":{"type":"integer"},"cost":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"{qty} * 3"}}},"net":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"{cost} * 2"}}}}}`

type planFixture struct {
	db               *Service
	catalog          *publication.Service
	actor            iam.Principal
	queue            *JobRepository
	repo             *RecordRepository
	dir, state, base string
}

func schemaDocument(doc string) map[string]json.RawMessage {
	return map[string]json.RawMessage{"Invoice": json.RawMessage(doc)}
}

func (f *planFixture) launch(t *testing.T) {
	t.Helper()
	db := f.db
	f.catalog = publication.New(resources.Factory(), instance.NewFiles(f.dir, f.state), publication.Acceptance{
		Verify: db.VerifyCatalog, Apply: db.PublishCatalogExpected, RoleKeys: db.RoleKeys, PendingRoleKeys: db.PendingRoleKeys, Current: db.CatalogPublication, SourceFiles: db.CatalogSourceFiles,
		LegacyACL: db.LegacyRecordACL, PublishRestore: db.PublishRestore, FieldHasValues: db.FieldHasValues,
		PublishImport: db.PublishImport, PublishObjectACL: db.PublishObjectACL, PublishObjectDefinitions: db.PublishObjectDefinitions, SchemaPlans: db, Purge: db.PurgeCatalogMember,
	}, db.PrepareRecordModel)
	if err := f.catalog.Publish(t.Context()); err != nil {
		t.Fatal(err)
	}
	f.repo = db.Records(f.catalog.Snapshot)
}

func publishedFactoryFixture(t *testing.T) *planFixture {
	t.Helper()
	ctx := t.Context()
	f := &planFixture{db: &Service{sessionPool: testmetadata.Database(t)}, dir: t.TempDir(), state: filepath.Join(t.TempDir(), "state")}
	f.launch(t)
	accounts := f.db.Accounts()
	if err := iam.NewRegistration(accounts).Register(ctx, "planadmin", "schema plan password!", nil); err != nil {
		t.Fatal(err)
	}
	id, _, err := accounts.Credential(ctx, "planadmin")
	if err != nil {
		t.Fatal(err)
	}
	f.actor.SubjectID = id
	f.base = f.catalog.Snapshot().Digest()
	return f
}

func schemaPlanFixture(t *testing.T) *planFixture {
	t.Helper()
	ctx := t.Context()
	f := publishedFactoryFixture(t)
	var err error
	f.queue, err = f.db.OpenJobs(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f.base, err = f.catalog.SubmitAs(ctx, f.actor, f.base, schemaDocument(initialPlanObject))
	if err != nil {
		t.Fatal(err)
	}
	return f
}

func (f *planFixture) enqueue(t *testing.T, doc string) jobs.Job {
	t.Helper()
	j, err := f.catalog.QueueAs(t.Context(), f.actor, f.base, schemaDocument(doc))
	if err != nil {
		t.Fatal(err)
	}
	return j
}

func (f *planFixture) claim(t *testing.T) jobs.Job {
	t.Helper()
	j, err := f.queue.Claim(t.Context(), []string{publication.SchemaPlanKind}, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	return j
}

func (f *planFixture) step(t *testing.T) jobs.Step {
	t.Helper()
	j := f.claim(t)
	step, err := f.catalog.RunSchemaPlan(t.Context(), j)
	if err != nil || !step.Committed {
		t.Fatalf("checkpoint %s: %+v %v", j.Checkpoint, step, err)
	}
	return step
}

func (f *planFixture) verify(t *testing.T, revision string, staged bool) {
	t.Helper()
	ctx := t.Context()
	digest, err := f.db.CatalogPublication(ctx)
	if err != nil || digest != revision || f.catalog.Snapshot().Digest() != revision {
		t.Fatal("different active publication", digest, revision, err)
	}
	var prepared bool
	if err := f.db.sessionPool.QueryRow(ctx, `SELECT model?'stage' FROM mpcrm_data.publication_state WHERE singleton`).Scan(&prepared); err != nil || prepared != staged {
		t.Fatal("unexpected pending stage", prepared, err)
	}
}

func TestSchemaPlanResumesWithoutExposingPartialResults(t *testing.T) {
	f := schemaPlanFixture(t)
	ctx := t.Context()
	rows := make([]map[string]any, schemaPageSize+1)
	for i := range rows {
		rows[i] = map[string]any{"name": fmt.Sprintf("Invoice %d", i), "qty": 4}
	}
	if err := f.repo.run(ctx, f.actor, func(tx *recordTx) error { return tx.importRecords("Invoice", rows, 0) }); err != nil {
		t.Fatal(err)
	}
	var first string
	if err := f.db.sessionPool.QueryRow(ctx, "SELECT id FROM mpcrm_data.obj_invoice ORDER BY id LIMIT 1").Scan(&first); err != nil {
		t.Fatal(err)
	}
	job := f.enqueue(t, targetPlanObject)
	if again := f.enqueue(t, targetPlanObject); again.ID != job.ID {
		t.Fatal("duplicate job", again.ID)
	}
	f.verify(t, f.base, false)
	f.step(t)
	f.verify(t, f.base, true)
	if err := f.catalog.LoadAccepted(ctx); err != nil {
		t.Fatal("loading accepted catalog with a pending stage", err)
	}
	f.verify(t, f.base, true)
	abandoned := f.claim(t)
	if _, err := f.db.sessionPool.Exec(ctx, "UPDATE mpcrm_jobs.jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", job.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := f.catalog.RunSchemaPlan(ctx, abandoned); !errors.Is(err, jobs.ErrLeaseLost) {
		t.Fatal("lost worker made progress", err)
	}
	firstPage := f.step(t)
	if firstPage.Processed != schemaPageSize {
		t.Fatal(firstPage.Processed)
	}
	f.launch(t)
	f.verify(t, f.base, true)
	row, err := f.repo.Get(ctx, f.actor, "Invoice", first)
	if err != nil || row.Values["cost"] != "8" || row.Values["net"] != nil {
		t.Fatal(row, err)
	}
	if _, err = f.repo.Update(ctx, f.actor, "Invoice", first, records.Change{Version: row.Version, Values: map[string]any{"qty": 5}}); err != nil {
		t.Fatal(err)
	}
	var progress schemaCheckpoint
	for i := 0; i < 15; i++ {
		if step := f.step(t); step.Done {
			break
		} else if err := json.Unmarshal(step.Checkpoint, &progress); err != nil {
			t.Fatal(err)
		}
		f.verify(t, f.base, true)
		row, err = f.repo.Get(ctx, f.actor, "Invoice", first)
		if err != nil || row.Values["cost"] != "10" || row.Values["net"] != nil {
			t.Fatal("partial result visible", row, err)
		}
	}
	if progress.Restarts != 1 || progress.Index != 2 {
		t.Fatal(progress)
	}
	final := f.catalog.Snapshot().Digest()
	if final == f.base {
		t.Fatal("did not activate")
	}
	f.verify(t, final, false)
	row, err = f.repo.Get(ctx, f.actor, "Invoice", first)
	if err != nil || row.Values["cost"] != "15" || row.Values["net"] != "30" {
		t.Fatal(row, err)
	}
	var correct int
	if err := f.db.sessionPool.QueryRow(ctx, "SELECT count(*) FROM mpcrm_data.obj_invoice WHERE a_cost=a_qty*3 AND a_net=a_cost*2").Scan(&correct); err != nil || correct != len(rows) {
		t.Fatal(correct, err)
	}
	done, err := f.queue.GetOwnedJob(ctx, job.ID, f.actor.SubjectID)
	if err != nil || done.State != "succeeded" || done.Processed != int64(schemaPageSize+2*len(rows)) {
		t.Fatal(done, err)
	}
	f.launch(t)
	f.verify(t, final, false)
}

func TestSchemaPlanDiscardAndStaleActivation(t *testing.T) {
	f := schemaPlanFixture(t)
	ctx := t.Context()
	for _, doc := range []string{strings.Replace(initialPlanObject, `"qty":`, `"extra":{"type":"integer"},"qty":`, 1), strings.Replace(targetPlanObject, `{"field":"qty"}`, `{"field":"qty","unique":true}`, 1)} {
		if _, err := f.catalog.QueueAs(ctx, f.actor, f.base, schemaDocument(doc)); !errors.Is(err, metadata.ErrInvalidChange) {
			t.Fatal("unsupported plan", err)
		}
	}
	var more strings.Builder
	for i := 0; i <= maxSchemaFields; i++ {
		fmt.Fprintf(&more, `"cost%d":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"{qty} * 3"}}},`, i)
	}
	huge := strings.Replace(initialPlanObject, `"qty":`, more.String()+`"qty":`, 1)
	if _, err := f.catalog.QueueAs(ctx, f.actor, f.base, schemaDocument(huge)); err == nil {
		t.Fatal("unbounded plan")
	} else if issue, ok := metadata.ObjectChangeIssue(err); !ok || issue.Code != "schema_plan_limit" {
		t.Fatal(issue, err)
	}
	f.enqueue(t, targetPlanObject)
	for i := 0; i < 5; i++ {
		f.step(t)
	}
	f.verify(t, f.base, true)
	job := f.claim(t)
	if err := f.queue.Fail(ctx, job, 0, true, jobs.Failure{Code: jobs.FailurePermanent}); err != nil {
		t.Fatal(err)
	}
	f.verify(t, f.base, false)
	f.enqueue(t, targetPlanObject)
	f.step(t)
	other, err := f.catalog.SubmitAs(ctx, f.actor, f.base, schemaDocument(strings.Replace(initialPlanObject, "* 2", "* 7", 1)))
	if err != nil {
		t.Fatal(err)
	}
	job = f.claim(t)
	if _, err := f.catalog.RunSchemaPlan(ctx, job); !errors.Is(err, jobs.ErrPermanent) || !errors.Is(err, metadata.ErrRevisionConflict) {
		t.Fatal(err)
	}
	if err := f.queue.Fail(ctx, job, 0, true, jobs.Failure{Code: jobs.FailurePermanent}); err != nil {
		t.Fatal(err)
	}
	f.verify(t, other, false)
}

func TestSchemaPlanActivationRollsBackOnRevokedGrant(t *testing.T) {
	f := schemaPlanFixture(t)
	ctx := t.Context()
	row, err := f.repo.Create(ctx, f.actor, "Invoice", records.Change{Values: map[string]any{"name": "old", "qty": 3}})
	if err != nil {
		t.Fatal(err)
	}
	f.enqueue(t, strings.Replace(initialPlanObject, "* 2", "* 3", 1))
	f.step(t)
	f.step(t)
	// This change races the final handoff. The source journal must roll
	// back and the next pass must include the newly committed quantity.
	if _, err := f.repo.Update(ctx, f.actor, "Invoice", row.ID, records.Change{Version: row.Version, Values: map[string]any{"qty": 4}}); err != nil {
		t.Fatal(err)
	}
	step := f.step(t)
	var cp schemaCheckpoint
	if step.Done || json.Unmarshal(step.Checkpoint, &cp) != nil || cp.Restarts != 1 || step.Processed != 1 {
		t.Fatal(step, cp)
	}
	f.verify(t, f.base, true)
	f.launch(t)
	if _, err := f.db.sessionPool.Exec(ctx, "DELETE FROM "+administrators+" WHERE user_id=$1", f.actor.SubjectID); err != nil {
		t.Fatal(err)
	}
	job := f.claim(t)
	if _, err := f.catalog.RunSchemaPlan(ctx, job); !errors.Is(err, jobs.ErrPermanent) || !errors.Is(err, records.ErrForbidden) {
		t.Fatal("revoked grant", err)
	}
	f.verify(t, f.base, true)
	if err := f.queue.Fail(ctx, job, 0, true, jobs.Failure{Code: jobs.FailurePermanent}); err != nil {
		t.Fatal(err)
	}
	f.verify(t, f.base, false)
	var accepted int
	if err := f.db.sessionPool.QueryRow(ctx, "SELECT a_cost FROM mpcrm_data.obj_invoice WHERE id=$1", row.ID).Scan(&accepted); err != nil || accepted != 8 {
		t.Fatal(accepted, err)
	}
	var cleaned bool
	if err := f.db.sessionPool.QueryRow(ctx, "SELECT payload::jsonb='{}'::jsonb FROM mpcrm_jobs.jobs WHERE id=$1", job.ID).Scan(&cleaned); err != nil || !cleaned {
		t.Fatal(cleaned, err)
	}
}

func TestSchemaPlanIndexOnly(t *testing.T) {
	f := schemaPlanFixture(t)
	job := f.enqueue(t, strings.Replace(initialPlanObject, `{"fields"`, `{"settings":{"indexes":{"fields":[{"field":"qty"}]}},"fields"`, 1))
	f.step(t)
	f.step(t)
	f.launch(t)
	f.verify(t, f.base, true)
	if step := f.step(t); !step.Done {
		t.Fatal("index not activated")
	}
	if run, err := f.queue.GetOwnedJob(t.Context(), job.ID, f.actor.SubjectID); err != nil || run.State != "succeeded" || run.Processed != 0 {
		t.Fatal(run, err)
	}
	f.verify(t, f.catalog.Snapshot().Digest(), false)
}
