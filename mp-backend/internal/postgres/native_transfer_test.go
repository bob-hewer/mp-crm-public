package postgres

import (
	"encoding/json"
	"errors"
	"reflect"
	"testing"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
	"mpcrm/internal/iam"
)

func TestNativeTransferReusesDuplicateAndRewritesLinks(t *testing.T) {
	ctx := t.Context()
	const client = `{"fields":{"email":{"type":"short_text"}},"settings":{"indexes":{"fields":[{"field":"email","dedup":true}]}}}`
	src, dst := schemaPlanFixture(t), schemaPlanFixture(t)
	publish := func(f *planFixture, definitions map[string]json.RawMessage) {
		t.Helper()
		if _, err := f.catalog.SubmitAs(ctx, f.actor, f.base, definitions); err != nil {
			t.Fatal(err)
		}
	}
	publish(src, map[string]json.RawMessage{"Client": json.RawMessage(client), "Purchase": json.RawMessage(`{"fields":{"buyer":{"type":"relation"}},"relations":{"buyer":{"targets":["Client"]}}}`)})
	publish(dst, map[string]json.RawMessage{"Client": json.RawMessage(client)})
	customer := fCreate(t, src.repo, src.actor, "Client", map[string]any{"name": "from source", "email": "a@example.com"})
	booking := fCreate(t, src.repo, src.actor, "Purchase", map[string]any{"name": "booking", "buyerId": customer.ID})
	existing := fCreate(t, dst.repo, dst.actor, "Client", map[string]any{"name": "current", "email": "a@example.com"})
	request := transfer.ExportRequest{Objects: []string{"Client", "Purchase"}, Records: map[string][]string{"Client": {customer.ID}, "Purchase": {booking.ID}}}
	if _, err := transfer.Export(ctx, iam.Principal{SubjectID: records.NewID()}, request, src.catalog, src.repo); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("ordinary export", err)
	}
	pack, err := transfer.Export(ctx, src.actor, request, src.catalog, src.repo)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(pack)
	if err != nil {
		t.Fatal(err)
	}
	var input transfer.NativeImport
	if err = json.Unmarshal(raw, &input.Package); err != nil {
		t.Fatal(err)
	}
	preview := func() transfer.NativeReview {
		t.Helper()
		review, err := input.Process(ctx, dst.actor, dst.catalog, dst.repo)
		if err != nil {
			t.Fatal(err)
		}
		return review
	}
	review := preview()
	if review.Digest != "" || len(review.Matches[customer.ID]) != 1 || review.Matches[customer.ID][0].ID != existing.ID {
		t.Fatalf("missing duplicate %#v", review)
	}
	if dst.catalog.Snapshot().HasRecordObject("Purchase") {
		t.Fatal("preview published schema")
	}
	onlyPurchase := input
	onlyPurchase.Objects = []string{"Purchase"}
	onlyPurchase.Records = []string{booking.ID}
	missing, err := onlyPurchase.Process(ctx, dst.actor, dst.catalog, dst.repo)
	if err != nil || missing.Digest != "" || missing.External[customer.ID] != "Client" || len(missing.Conflicts) != 1 || missing.Conflicts[0].Code != "missing_reference" {
		t.Fatal("external reference was not reported", missing, err)
	}
	onlyPurchase.Replacements = map[string]string{customer.ID: existing.ID}
	mapped, err := onlyPurchase.Process(ctx, dst.actor, dst.catalog, dst.repo)
	if err != nil || mapped.Digest == "" || mapped.Records != 1 {
		t.Fatal("cannot resolve external reference", mapped, err)
	}
	create := input
	create.Decisions = map[string]string{customer.ID: "create"}
	newBoth, err := create.Process(ctx, dst.actor, dst.catalog, dst.repo)
	if err != nil || newBoth.Digest == "" || newBoth.Records != 2 {
		t.Fatal("a suggestion blocked explicit creation", newBoth, err)
	}
	input.Decisions = map[string]string{customer.ID: existing.ID}
	review = preview()
	if review.Digest == "" || review.Records != 1 {
		t.Fatalf("unresolved %#v", review)
	}
	input.Digest = review.Digest
	if _, err := dst.repo.Update(ctx, dst.actor, "Client", existing.ID, records.Change{Version: existing.Version, Values: map[string]any{"name": "edited"}}); err != nil {
		t.Fatal(err)
	}
	if _, err = input.Process(ctx, dst.actor, dst.catalog, dst.repo); !errors.Is(err, records.ErrConflict) {
		t.Fatal("stale confirmation", err)
	}
	if dst.catalog.Snapshot().HasRecordObject("Purchase") {
		t.Fatal("stale preview published schema")
	}
	input.Digest = ""
	input.Digest = preview().Digest
	result := preview()
	if result.Records != 1 {
		t.Fatal(result)
	}
	roles := map[string]bool{metadata.GeneralRoleID: true}
	created, _ := dst.catalog.Snapshot().RecordACL("Client", roles)
	imported, _ := dst.catalog.Snapshot().RecordACL("Purchase", roles)
	if len(created.Grants) != 9 || !reflect.DeepEqual(imported.Grants, created.Grants) {
		t.Fatal("imported object lacks the destination's factory permissions", imported)
	}
	row, err := dst.repo.Get(ctx, dst.actor, "Purchase", booking.ID)
	if err != nil || row.Values["buyerId"] != existing.ID {
		t.Fatal("bad remapped link", row, err)
	}
	row, err = dst.repo.Get(ctx, dst.actor, "Client", existing.ID)
	if err != nil || row.Values["name"] != "edited" {
		t.Fatal("overwritten duplicate", row, err)
	}
	if _, err = dst.repo.Get(ctx, dst.actor, "Client", customer.ID); !errors.Is(err, records.ErrNotFound) {
		t.Fatal("duplicate inserted", err)
	}
	if err = dst.catalog.LoadAccepted(ctx); err != nil {
		t.Fatal("reload", err)
	}
}

func TestNativeDefinitionSelectionAndConflicts(t *testing.T) {
	f := schemaPlanFixture(t)
	ctx := t.Context()
	pack, err := transfer.Export(ctx, f.actor, transfer.ExportRequest{Objects: []string{"Invoice"}}, f.catalog, f.repo)
	if err != nil {
		t.Fatal(err)
	}
	pack.Objects["Invoice"] = json.RawMessage(`{"fields":{"qty":{"type":"short_text"}}}`)
	pack.Objects["Shipment"] = json.RawMessage(`{"fields":{"source":{"type":"relation"}},"relations":{"source":{"targets":["Outside"]}}}`)
	input := transfer.NativeImport{Package: pack}
	review, err := input.Process(ctx, f.actor, f.catalog, f.repo)
	if err != nil || review.Digest != "" || len(review.Conflicts) < 2 {
		t.Fatal(review, err)
	}
	input.Objects = []string{"Invoice"}
	input.KeepExisting = []string{"Invoice"}
	review, err = input.Process(ctx, f.actor, f.catalog, f.repo)
	if err != nil || review.Digest != "" || len(review.Conflicts) != 1 {
		t.Fatal("type mismatch was hidden", review, err)
	}
	input.Package.Objects["Invoice"] = json.RawMessage(`{"fields":{"note":{"type":"short_text"},"qty":{"type":"integer","settings":{"required":true}}}}`)
	review, err = input.Process(ctx, f.actor, f.catalog, f.repo)
	if err != nil || review.Digest == "" {
		t.Fatal(review, err)
	}
	input.Digest = review.Digest
	if _, err = input.Process(ctx, f.actor, f.catalog, f.repo); err != nil {
		t.Fatal(err)
	}
	c := f.catalog.Snapshot()
	for _, key := range []string{"note", "qty", "cost"} {
		if _, _, ok := c.RecordField("Invoice", key); !ok {
			t.Fatal(key)
		}
	}
	if c.HasRecordObject("Shipment") {
		t.Fatal("unselected object imported")
	}
	input.Digest = ""
	input.KeepExisting = nil
	input.Package.Version++
	if _, err = input.Process(ctx, f.actor, f.catalog, f.repo); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("future version", err)
	}
	input.Package.Version--
	input.Objects = []string{"Role"}
	input.Package.Objects["Role"] = json.RawMessage(`{}`)
	if _, err = input.Process(ctx, f.actor, f.catalog, f.repo); !errors.Is(err, metadata.ErrChangeForbidden) {
		t.Fatal("system object", err)
	}
}

func TestNativeDuplicatesInsideNewObject(t *testing.T) {
	f := schemaPlanFixture(t)
	first, second, order := records.NewID(), records.NewID(), records.NewID()
	request := transfer.NativeImport{Package: transfer.Package{Format: "mpcrm.configuration", Version: 1,
		Objects: map[string]json.RawMessage{
			"Client":   json.RawMessage(`{"settings":{"indexes":{"fields":[{"field":"name","dedup":true}]}},"fields":{"agent":{"type":"relation"}},"relations":{"agent":{"targets":["User"]}}}`),
			"Purchase": json.RawMessage(`{"fields":{"client":{"type":"relation"}},"relations":{"client":{"targets":["Client"]}}}`),
		},
		Records: []records.Node{
			{Object: "Client", ID: first, Values: map[string]any{"name": "Vendor"}},
			{Object: "Client", ID: second, Values: map[string]any{"name": "VENDOR", "agentId": records.NewID()}},
			{Object: "Purchase", ID: order, Values: map[string]any{"name": "Order", "clientId": second}},
		},
	}}
	run := func() transfer.NativeReview {
		t.Helper()
		out, err := request.Process(t.Context(), f.actor, f.catalog, f.repo)
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	if preview := run(); preview.Digest != "" || len(preview.Matches[second]) != 1 || preview.Matches[second][0].ID != first {
		t.Fatal("missing peer match", preview)
	}
	request.Decisions = map[string]string{second: "create"}
	if preview := run(); preview.Digest != "" || len(preview.External) != 1 || len(preview.Conflicts) != 1 || preview.Conflicts[0].Code != "missing_reference" {
		t.Fatal("outgoing reference needed to create the second client", preview)
	}
	request.Decisions[second] = first
	resolved := run()
	if len(resolved.External) != 0 || len(resolved.Conflicts) != 0 {
		t.Fatal("discarded duplicate still requires its own agent", resolved)
	}
	request.Digest = resolved.Digest
	if request.Digest == "" || run().Records != 2 {
		t.Fatal("unresolved peer")
	}
	got, err := f.repo.Get(t.Context(), f.actor, "Purchase", order)
	if err != nil || got.Values["clientId"] != first {
		t.Fatal(got, err)
	}
}

func TestNativeCompositeIndexRoundTrip(t *testing.T) {
	ctx := t.Context()
	source, target := schemaPlanFixture(t), schemaPlanFixture(t)
	const doc = `{"fields":{"groupCode":{"type":"short_text"},"num":{"type":"integer"}},"settings":{"indexes":{"groups":[{"fields":["groupCode","num"],"unique":true}]}}}`
	if _, err := source.catalog.SubmitAs(ctx, source.actor, source.base, map[string]json.RawMessage{"Ledger": json.RawMessage(doc)}); err != nil {
		t.Fatal(err)
	}
	pack, err := transfer.Export(ctx, source.actor, transfer.ExportRequest{Objects: []string{"Ledger"}}, source.catalog, source.repo)
	if err != nil {
		t.Fatal(err)
	}
	req := transfer.NativeImport{Package: pack}
	run := func() transfer.NativeReview {
		t.Helper()
		result, err := req.Process(ctx, target.actor, target.catalog, target.repo)
		if err != nil || len(result.Conflicts) > 0 {
			t.Fatal(result, err)
		}
		return result
	}
	req.Digest = run().Digest
	if req.Digest == "" || len(run().Objects) != 1 {
		t.Fatal("missing index publication")
	}
	groups := target.catalog.Snapshot().Indexes("Ledger").Groups
	if len(groups) != 1 || groups[0].ID == 0 || !groups[0].Unique {
		t.Fatal(groups)
	}
	req.Digest = ""
	if len(run().Objects) != 0 {
		t.Fatal("second transfer changed group identity")
	}
}

func TestNativeDuplicateDefaults(t *testing.T) {
	f := schemaPlanFixture(t)
	ctx := t.Context()
	const doc = `{"fields":{"code":{"type":"short_text","settings":{"defaultValue":"COMMON"}}},"settings":{"indexes":{"fields":[{"field":"code","dedup":true}]}}}`
	objects := map[string]json.RawMessage{"Client": json.RawMessage(doc)}
	if _, err := f.catalog.SubmitAs(ctx, f.actor, f.base, objects); err != nil {
		t.Fatal(err)
	}
	id := records.NewID()
	values := map[string]any{"name": "incoming"}
	request := transfer.NativeImport{Package: transfer.Package{Format: "mpcrm.configuration", Version: 1,
		Objects: objects, Records: []records.Node{{Object: "Client", ID: id, Values: values}},
	}}
	run := func() transfer.NativeReview {
		t.Helper()
		got, err := request.Process(ctx, f.actor, f.catalog, f.repo)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	base := f.catalog.Snapshot().Digest()
	check := &records.ImportCheck{Rows: request.Package.Records}
	var err error
	check.Matches, err = f.repo.ImportMatches(ctx, f.actor, base, check.Rows)
	if err != nil || len(check.Matches) != 0 {
		t.Fatal("expected empty destination", check.Matches, err)
	}
	existing := fCreate(t, f.repo, f.actor, "Client", map[string]any{"name": "current", "code": "COMMON"})
	if err := f.repo.ImportRecords(ctx, f.actor, base, [][]records.Node{check.Rows}, check); !errors.Is(err, records.ErrConflict) {
		t.Fatal("transaction missed a new default match", err)
	}

	checkMatch := func() {
		t.Helper()
		got := run()
		hits := got.Matches[id]
		if got.Digest != "" || len(got.Conflicts) != 1 || got.Conflicts[0].Code != "duplicate" || len(hits) != 1 || hits[0].ID != existing.ID || len(hits[0].Fields) != 1 || hits[0].Fields[0] != "code" {
			t.Fatalf("expected duplicate on code: %#v", got)
		}
	}
	values["code"] = "COMMON"
	checkMatch()
	values["code"] = nil
	if got := run(); got.Digest == "" || len(got.Matches) != 0 {
		t.Fatal("explicit null must suppress default", got)
	}
	delete(values, "code")
	checkMatch()
	if _, ok := values["code"]; ok {
		t.Fatal("preview mutated source values")
	}
	request.Decisions = map[string]string{id: "create"}
	request.Digest = run().Digest
	if request.Digest == "" || run().Records != 1 {
		t.Fatal("could not confirm explicit creation")
	}
	row, err := f.repo.Get(ctx, f.actor, "Client", id)
	if err != nil || row.Values["code"] != "COMMON" {
		t.Fatal("different default at commit", row, err)
	}
}

func TestNativeUniqueDefaults(t *testing.T) {
	f := schemaPlanFixture(t)
	first, second := records.NewID(), records.NewID()
	const doc = `{"fields":{"code":{"type":"short_text","settings":{"defaultValue":"COMMON"}}},"settings":{"indexes":{"fields":[{"field":"code","unique":true}]}}}`
	request := transfer.NativeImport{Package: transfer.Package{Format: "mpcrm.configuration", Version: 1,
		Objects: map[string]json.RawMessage{"Client": json.RawMessage(doc)},
		Records: []records.Node{
			{Object: "Client", ID: first, Values: map[string]any{"name": "first"}},
			{Object: "Client", ID: second, Values: map[string]any{"name": "second"}},
		},
	}}
	run := func() transfer.NativeReview {
		t.Helper()
		got, err := request.Process(t.Context(), f.actor, f.catalog, f.repo)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	checkConflict := func(stored bool) {
		t.Helper()
		request.Decisions = nil
		got := run()
		hits := got.Matches[second]
		if got.Digest != "" || len(got.Conflicts) != 1 || got.Conflicts[0].Code != "duplicate" {
			t.Fatal("expected duplicate before confirmation", got)
		}
		request.Decisions = map[string]string{second: "create"}
		got = run()
		if got.Digest != "" || len(got.Conflicts) != 1 || got.Conflicts[0].Code != "unique_conflict" {
			t.Fatal("expected unresolved unique conflict", got)
		}
		if len(hits) != 1 || hits[0].ID != first || !hits[0].Unique || (hits[0].Version > 0) != stored {
			t.Fatal("expected first client", hits)
		}
	}
	// The same default key must match a package peer before the object
	// exists and the persisted row after publishing the object.
	checkConflict(false)
	request.Decisions[second] = first
	request.Digest = run().Digest
	if request.Digest == "" || run().Records != 1 {
		t.Fatal("could not reuse package peer")
	}
	request.Digest = ""
	request.Package.Records = request.Package.Records[1:]
	checkConflict(true)
}

func TestNativeSharedOptionCatalogDependency(t *testing.T) {
	f := schemaPlanFixture(t)
	const id = "f47ac10b-58cc-4372-a567-0e02b2c3d479"
	const options = `{"name":"Choices","options":["a","b"]}`
	quote := json.RawMessage(`{"fields":{"code":{"type":"enum","settings":{"optionSource":{"kind":"catalog","catalogId":"` + id + `"}}}}}`)
	req := transfer.NativeImport{Package: transfer.Package{Format: "mpcrm.configuration", Version: 1,
		Objects:  map[string]json.RawMessage{"Quote": quote, "Second": quote},
		Catalogs: map[string]json.RawMessage{id: json.RawMessage(options)},
	}}
	run := func() transfer.NativeReview {
		t.Helper()
		got, err := req.Process(t.Context(), f.actor, f.catalog, f.repo)
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	preview := run()
	if len(preview.Dependencies) != 0 || len(preview.Conflicts) != 0 || preview.Digest == "" || len(preview.Catalogs) != 1 || preview.Catalogs[0] != id {
		t.Fatal("catalog was not shared", preview)
	}
	req.Objects = []string{"Quote"}
	delete(req.Package.Catalogs, id)
	if got := run(); got.Digest != "" || len(got.Conflicts) != 1 || got.Conflicts[0].Code != "missing_option_catalog" || got.Conflicts[0].Path != "/fields/code/settings/optionSource/catalogId" {
		t.Fatal("missing standalone catalog", got)
	}
	req.Package.Catalogs[id] = json.RawMessage(options)
	req.Digest = run().Digest
	if req.Digest == "" || len(run().Conflicts) > 0 {
		t.Fatal("failed to install the selected object with its catalog")
	}
	c := f.catalog.Snapshot()
	if c.HasRecordObject("Second") || c.Definitions().OptionCatalogs[id].Name != "Choices" {
		t.Fatal("incorrect selection")
	}
	exported, err := transfer.Export(t.Context(), f.actor, transfer.ExportRequest{Objects: []string{"Quote"}}, f.catalog, f.repo)
	if err != nil || len(exported.Objects) != 1 || len(exported.Catalogs) != 1 || string(exported.Catalogs[id]) != options {
		t.Fatal("incomplete export", err, exported)
	}
	req.Digest = ""
	req.Objects = []string{"Second"}
	req.Package.Catalogs[id] = json.RawMessage(`{"name":"Changed","options":["a","b"]}`)
	if got := run(); got.Digest != "" || len(got.Conflicts) != 1 || got.Conflicts[0].Code != "different_definition" {
		t.Fatal("catalog replacement accepted", got)
	}
	delete(req.Package.Catalogs, id)
	if got := run(); got.Digest == "" || len(got.Conflicts) > 0 || len(got.Catalogs) != 0 || len(got.Dependencies) != 0 {
		t.Fatal("installed catalog not reused", got)
	}
}
