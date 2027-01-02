package app

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"mpcrm/internal/config"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/presentation"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/schema"
	"mpcrm/internal/iam"
	"mpcrm/internal/migrations"
	"mpcrm/internal/postgres"
	testmetadata "mpcrm/internal/testutil/metadata"
)

// Use the production listener and browser routes on an ephemeral loopback port.
// The SQL repository also exercises the session manager's cache-miss path.
func TestBrowserAdministratorPublishesDurableMetadata(t *testing.T) {
	pool := testmetadata.Database(t)
	ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
	defer cancel()
	conn := pool.Config().ConnConfig
	dbCfg := config.PostgresConfig{User: conn.User, Password: conn.Password, Host: conn.Host, Port: int(conn.Port), Database: conn.Database}
	const origin = "http://crm.example.com"
	const manager = "/api/web/admin/metadata"
	const auth = "/api/web/iam/"
	root, state := t.TempDir(), filepath.Join(t.TempDir(), "state")
	var accounts *postgres.AccountRepository
	var publish func(context.Context) error
	var readSource func(string) ([]byte, error)
	start := func(first bool) (string, func()) {
		t.Helper()
		db, err := postgres.Open(ctx, dbCfg)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { db.Close() })
		store := databaseCatalogService(root, state, db)
		publish = store.Publish
		readSource = func(name string) ([]byte, error) {
			_, docs, err := db.CatalogSourceFiles(ctx)
			if err == nil && docs[name] == nil {
				return nil, os.ErrNotExist
			}
			return docs[name], err
		}
		if first {
			err = store.Publish(ctx)
		} else {
			err = store.LoadAccepted(ctx)
		}
		if err != nil {
			t.Fatal(err)
		}
		repo := db.SessionRepository()
		if err := repo.Prepare(ctx, first); err != nil {
			t.Fatal(err)
		}
		sessions := iam.NewSessionManager(repo, nil, time.Hour, false)
		accounts = db.Accounts().WithLoginLimits(iam.LoginLimits{Name: 2, IPInitial: 3, IPAfterHour: 2, IPAfterDay: 2})
		recordRepository := db.Records(store.Snapshot).WithRolePublication(store.PublishPendingRoles)
		providers := webProviders(accounts, sessions, store, recordRepository)
		providers.Webhooks, err = integrations.NewOutbound(recordRepository, make([]byte, 32), nil)
		if err != nil {
			t.Fatal(err)
		}
		srv, err := openHTTP(config.Config{HTTPAddress: "127.0.0.1:0", HTTPTrustedOrigin: origin, HTTPTrustedProxy: "127.0.0.1"}, sessions, providers, recordAPI{repository: recordRepository, keys: accounts, snapshot: store.Snapshot})
		if err != nil {
			t.Fatal(err)
		}
		stop := func() {
			if err := srv.Shutdown(context.Background()); err != nil {
				t.Error(err)
			}
			db.Close()
		}
		return "http://" + srv.Addr().String(), stop
	}
	base, stop := start(true)
	defer func() { stop() }()
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	client := &http.Client{Jar: jar, Timeout: 10 * time.Second}
	browser := &browserIAMClient{t: t, ctx: ctx, base: base, origin: origin, address: "192.0.2.1", client: client}
	call := browser.call
	marshal := func(in any) []byte {
		t.Helper()
		body, err := json.Marshal(in)
		if err != nil {
			t.Fatal(err)
		}
		return body
	}
	getView := func() metadata.ManagerView {
		t.Helper()
		var v metadata.ManagerView
		call("GET", manager, "", nil, 200, &v)
		return v
	}
	hasObject := func(v metadata.ManagerView, key string) bool {
		return slices.ContainsFunc(v.Objects, func(o metadata.ManagerObjectView) bool { return o.Key == key })
	}

	call("GET", manager, "", nil, 401, nil)
	const transfers = "/api/web/admin/configuration/history"
	call("GET", transfers, "", nil, 401, nil)
	var availability struct{ FirstAdminAvailable bool }
	call("GET", auth+"register", "", nil, 200, &availability)
	if !availability.FirstAdminAvailable {
		t.Fatal("System record unexpectedly closed first administrator registration")
	}
	const login = "admin@example.com"
	credentials := marshal(map[string]string{"login": login, "password": rand.Text()})
	call("POST", auth+"register", "", credentials, 201, nil)
	call("GET", auth+"register", "", nil, 200, &availability)
	if availability.FirstAdminAvailable {
		t.Fatal("administrator registration remained open")
	}
	users := pgx.Identifier{migrations.Namespace, schema.ObjectTable("User")}.Sanitize()
	var uid, userType string
	if err := pool.QueryRow(ctx, fmt.Sprintf("SELECT id::text,%s FROM %s WHERE %s=$1", schema.AttributeColumn("userType"), users, schema.AttributeColumn("login")), login).Scan(&uid, &userType); err != nil {
		t.Fatal(err)
	}
	if uid == iam.SystemUserID || userType != "user" {
		t.Fatal("registered browser principal was not a human User")
	}
	var challenge, session struct{ CSRFToken string }
	call("POST", auth+"login/challenge", "", nil, 200, &challenge)
	if challenge.CSRFToken == "" {
		t.Fatal("challenge is missing CSRF token")
	}
	call("POST", auth+"login", "", credentials, 403, nil)
	call("POST", auth+"login", challenge.CSRFToken, credentials, 200, &session)
	if session.CSRFToken == "" || session.CSRFToken == challenge.CSRFToken {
		t.Fatal("login did not issue a distinct session")
	}
	var who struct{ SubjectID, CSRFToken string }
	call("GET", auth+"session", "", nil, 200, &who)
	if who.SubjectID != uid || who.CSRFToken != session.CSRFToken {
		t.Fatal("session does not represent the registered User")
	}
	call("GET", "/api/v1/admin/metadata", "", nil, 404, nil)
	call("GET", "/api/v1/admin/environment", "", nil, 404, nil)
	call("PUT", "/api/v1/admin/environment", session.CSRFToken, []byte(`{}`), 404, nil)
	initial := getView()
	if len(initial.Revision) != 64 || !hasObject(initial, "User") || hasObject(initial, "ProjectSite") {
		t.Fatalf("unexpected initial metadata at %s", initial.Revision)
	}

	const spec = `{"fields":{"title":{"type":"short_text"}}}`
	const expressionSpec = `{"fields":{"title":{"type":"short_text"},"caption":{"type":"expression","settings":{"expressionTemplate":{"source":"Project {title}"}}}}}`
	checkProgram := func(v metadata.ManagerView) {
		t.Helper()
		for _, obj := range v.Objects {
			if obj.Key != "ProjectCaption" {
				continue
			}
			for _, f := range obj.Fields {
				if f.Key != "caption" {
					continue
				}
				if f.Program == nil || f.Program.Result != "text" || f.Program.Root.Op != "template" || !slices.Equal(f.Program.Dependencies, []string{"title"}) {
					t.Fatalf("missing published program: %+v", f)
				}
				return
			}
		}
		t.Fatal("missing expression field")
	}
	save := func(revision, object, doc string) []byte {
		return marshal(map[string]any{"revision": revision, "objects": map[string]json.RawMessage{object: json.RawMessage(doc)}})
	}
	var saved struct{ Revision string }
	body := marshal(map[string]any{"revision": initial.Revision, "objects": map[string]json.RawMessage{
		"ProjectSite": json.RawMessage(spec), "ProjectCaption": json.RawMessage(expressionSpec),
	}})
	call("POST", manager, "", body, 403, nil)
	call("POST", manager, session.CSRFToken, body, 200, &saved)
	if saved.Revision == "" || saved.Revision == initial.Revision {
		t.Fatal("explicit save did not publish a new revision")
	}
	view := getView()
	checkProgram(view)
	if view.Revision != saved.Revision || !hasObject(view, "ProjectSite") {
		t.Fatal("GET did not load the committed snapshot")
	}
	path := "definition/objects/ProjectSite.json"
	readSpec := func() {
		t.Helper()
		data, err := readSource(path)
		if err != nil {
			t.Fatal(err)
		}
		testmetadata.AssertSource(t, data, 1, []byte(spec))
		source, err := readSource("definition/objects/ProjectCaption.json")
		if err != nil {
			t.Fatal(err)
		}
		testmetadata.AssertSource(t, source, 1, []byte(expressionSpec))
	}
	readSpec()
	var physical bool
	if err := pool.QueryRow(ctx, `SELECT EXISTS(SELECT FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 AND column_name=$3 AND data_type='text')`, migrations.Namespace, schema.ObjectTable("ProjectSite"), schema.AttributeColumn("title")).Scan(&physical); err != nil || !physical {
		t.Fatal("published field missing from PostgreSQL", err)
	}
	var problem struct {
		Error  string `json:"error"`
		Issues []struct {
			Object string         `json:"object"`
			Field  string         `json:"field"`
			Path   string         `json:"path"`
			Code   string         `json:"code"`
			Params map[string]any `json:"params"`
		} `json:"issues"`
	}
	checkIssue := func(doc, field, path, code string) {
		t.Helper()
		problem.Issues = nil
		call("POST", manager, session.CSRFToken, save(saved.Revision, "ProjectSite", doc), 400, &problem)
		if problem.Error != "invalid_metadata_change" || len(problem.Issues) != 1 {
			t.Fatalf("metadata problem = %+v", problem)
		}
		issue := problem.Issues[0]
		if issue.Object != "ProjectSite" || issue.Field != field || issue.Path != path || issue.Code != code {
			t.Fatalf("metadata issue = %+v", issue)
		}
	}
	checkIssue(`{"fields":{"title":{"type":"short_text"},"stage":{"type":"enum","settings":{"options":[{"key":"open","label":"Open","active":"private-value"}]}}}}`, "stage", "/fields/stage/settings/options/0/active", "invalid_type")
	if problem.Issues[0].Params["expected"] != "boolean" {
		t.Fatalf("missing value type: %+v", problem.Issues[0])
	}
	checkIssue(`{"fields":{"title":{"type":"short_text","settings":{"maxLength":0}}}}`, "title", "/fields/title/settings/maxLength", "value_out_of_range")
	if problem.Issues[0].Params["min"] == nil {
		t.Fatalf("missing range bound: %+v", problem.Issues[0])
	}
	checkIssue(`{"fields":{"title":{"type":"short_text"},"caption":{"type":"expression","settings":{"expressionTemplate":{"source":"SUM({missing})"}}}}}`, "caption", "/fields/caption/settings/expressionTemplate/source", "invalid_expression")
	checkIssue(`{"settings":{"titleField":"missing"},"fields":{"title":{"type":"short_text"}}}`, "", "/settings/titleField", "invalid_title_field")
	checkIssue(`{"fields":{"title":{"type":"short_text"},"stage":{"type":"enum","settings":{"options":["open","open"]}}}}`, "stage", "/fields/stage/settings/options", "duplicate_option_key")
	checkIssue(`{"fields":{"title":{"type":"decimal"}}}`, "title", "/fields/title/type", "migration_required")
	checkIssue(`{"fields":{"title":{"type":"short_text"},"link":{"type":"relation"}},"relations":{"link":{"targets":["Missing"]}}}`, "link", "/relations/link/targets/0", "unknown_relation_target")
	checkIssue(`{"fields":{"title":{"type":"short_text"},"links":{"type":"relation_many"}},"relations":{"links":{"targets":["ProjectSite"],"inverseOf":"missing"}}}`, "links", "/relations/links/inverseOf", "invalid_inverse")
	// Existing equal titles must reject the unique setting and report its source address.
	call("POST", "/api/web/records/ProjectSite", session.CSRFToken, []byte(`{"values":{"name":"first","title":"duplicate"}}`), 201, nil)
	call("POST", "/api/web/records/ProjectSite", session.CSRFToken, []byte(`{"values":{"name":"second","title":"duplicate"}}`), 201, nil)
	checkIssue(`{"settings":{"indexes":{"fields":[{"field":"title","unique":true}]}},"fields":{"title":{"type":"short_text"}}}`, "", "/settings/indexes/fields/0", "unique_conflict")
	// The formula compiles but cannot fit the result domain for existing rows.
	overflow := fmt.Sprintf(`{"fields":{"title":{"type":"short_text"},"total":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"%s * 2"}}}}}`, bytes.Repeat([]byte("9"), 1000))
	checkIssue(overflow, "total", "/fields/total/settings/expressionTemplate/source", "calculation_overflow")
	readSpec()
	// A protected-only edit is discarded and leaves the committed digest unchanged.
	call("POST", manager, session.CSRFToken, save(saved.Revision, "User", spec), 200, nil)
	call("POST", manager, session.CSRFToken, save(initial.Revision, "ProjectSite", `{}`), 409, nil)
	readSpec()
	if _, err := readSource("definition/objects/User.json"); !os.IsNotExist(err) {
		t.Fatal("protected edit created a User override", err)
	}
	if got := getView(); got.Revision != saved.Revision {
		t.Fatal("protected or stale save changed the active metadata")
	}
	// Retyping a virtual input changes a stored dependent too. The confirmation
	// must target that dependent, even though its authored source is unchanged.
	computedSpec := func(source string) json.RawMessage {
		return json.RawMessage(fmt.Sprintf(`{"fields":{"dynamic":{"type":"expression","settings":{"expressionTemplate":{"source":%q}}},"captured":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"{dynamic}"}}}}}`, source))
	}
	call("POST", manager, session.CSRFToken, save(saved.Revision, "Invoice", string(computedSpec("2 * 3"))), 200, &saved)
	var invoice records.Row
	call("POST", "/api/web/records/Invoice", session.CSRFToken, []byte(`{"values":{"name":"Sample"}}`), 201, &invoice)
	if invoice.Values["dynamic"] != "6" || invoice.Values["captured"] != "6" {
		t.Fatalf("computed POST response: %#v", invoice)
	}
	batch := map[string]any{"revision": saved.Revision, "objects": map[string]json.RawMessage{"Invoice": computedSpec("Total {{ 2 * 3 }}")}}
	problem.Issues = nil
	call("POST", manager, session.CSRFToken, marshal(batch), 400, &problem)
	if len(problem.Issues) != 1 || problem.Issues[0].Field != "captured" || problem.Issues[0].Code != "migration_required" || problem.Issues[0].Params["irreversible"] != true || getView().Revision != saved.Revision {
		t.Fatalf("retype response: %+v", problem)
	}
	batch["retypes"] = []metadata.RetypeConfirmation{{Object: "Invoice", Field: "captured", From: "decimal", To: "text", Irreversible: true}}
	call("POST", manager, session.CSRFToken, marshal(batch), 200, &saved)
	checkInvoice := func() {
		var got records.Row
		call("GET", "/api/web/records/Invoice/"+invoice.ID, "", nil, 200, &got)
		if got.Values["dynamic"] != "Total 6" || got.Values["captured"] != "Total 6" {
			t.Fatalf("rebuild: %#v", got)
		}
	}
	checkInvoice()
	// The editor replaces complete definitions, including both card fields.
	// A second tab must observe the new revision before editing other flags.
	switches := func(card, flags bool) string {
		return fmt.Sprintf(`{"settings":{"priorityField":"rank","priorityEnabled":%[1]t,"calendarEnabled":%[1]t},
			"fields":{"start":{"type":"datetime"},
			"rank":{"type":"enum","settings":{"optionSource":{"kind":"catalog","catalogId":%[2]q}}},
			"description":{"type":"rich_text","settings":{"presentation":{"create":%[3]t,"compact":%[3]t,"detail":%[3]t}}},
			"checklist":{"type":"checklist","settings":{"presentation":{"create":%[3]t,"compact":%[3]t,"detail":%[3]t}}}}}`,
			flags, metadata.FieldCatalogID("Task", "priority"), card)
	}
	call("POST", manager, session.CSRFToken, save(saved.Revision, "Activity", switches(true, true)), 200, &saved)
	stale := saved.Revision
	call("POST", manager, session.CSRFToken, save(saved.Revision, "Activity", switches(false, true)), 200, &saved)
	call("POST", manager, session.CSRFToken, save(stale, "Activity", switches(true, false)), 409, nil)
	if got := getView(); got.Revision != saved.Revision || got.Revision == stale {
		t.Fatal("concurrent save changed the accepted revision")
	}
	call("POST", manager, session.CSRFToken, save(saved.Revision, "Activity", switches(false, false)), 200, &saved)
	// The collection picker consumes the browser schema, including the
	// schedule bindings on an instance object with custom scalar names.
	const order = `{"settings":{"tasksEnabled":true},"fields":{}}`
	call("POST", manager, session.CSRFToken, save(saved.Revision, "Order", order), 200, &saved)
	defaultModes := map[string]string{
		"openCard": "panel", "createCard": "dialog", "openRelatedCard": "dialog", "createRelatedCard": "dialog",
		"openCalendarCard": "dialog", "createCalendarCard": "dialog", "openBoardCard": "dialog", "createBoardCard": "dialog",
	}
	checkOpening := func(object string, modes map[string]string) {
		t.Helper()
		var result struct{ Items []map[string]any }
		call("GET", "/api/web/records", "", nil, 200, &result)
		for _, item := range result.Items {
			if item["object"] == object {
				for name, value := range modes {
					if item[name] != value {
						t.Fatalf("%s.%s: got %v, want %q", object, name, item[name], value)
					}
				}
				return
			}
		}
		t.Fatalf("missing object %s", object)
	}
	checkOpening("Order", defaultModes)
	checkOpening("Task", defaultModes)
	checkOpening("Group", defaultModes)
	// Adding the first Kanban grouping field to a populated object must
	// keep all schedule roles and expose a usable set of columns.
	call("POST", "/api/web/records/Order", session.CSRFToken, []byte(`{"values":{"name":"Sample"}}`), 201, nil)
	var extended map[string]map[string]json.RawMessage
	if err := json.Unmarshal([]byte(order), &extended); err != nil {
		t.Fatal(err)
	}
	for name := range defaultModes {
		extended["settings"][name] = marshal("expanded")
		call("POST", manager, session.CSRFToken, save(saved.Revision, "Order", string(marshal(extended))), 400, &problem)
		if len(problem.Issues) != 1 || problem.Issues[0].Path != "/settings/"+name || problem.Issues[0].Code != "invalid_choice" {
			t.Fatalf("unexpected opening mode rejection: %+v", problem)
		}
		delete(extended["settings"], name)
	}
	orderModes := map[string]string{
		"openCard": "dialog", "createCard": "panel", "openRelatedCard": "panel", "createRelatedCard": "panel",
		"openCalendarCard": "panel", "createCalendarCard": "dialog", "openBoardCard": "dialog", "createBoardCard": "panel",
	}
	for name, value := range orderModes {
		extended["settings"][name] = marshal(value)
	}
	extended["fields"]["status"] = json.RawMessage(`{"type":"enum","settings":{"label":"Progress",
		"options":[{"key":"column1","label":"New"},{"key":"column2","label":"Done"}]}}`)
	call("POST", manager, session.CSRFToken, save(saved.Revision, "Order", string(marshal(extended))), 200, &saved)
	checkOrderPresentation := func() {
		t.Helper()
		checkOpening("Order", orderModes)
		var got records.RecordSchema
		call("GET", "/api/web/records/Order/schema", "", nil, 200, &got)
		status := got.Fields["status"]
		if status.Type != "enum" || status.Multiple || !bytes.Contains(status.Settings["options"], []byte("column2")) {
			t.Fatal("missing Kanban grouping field", status)
		}
		if got.Revision != saved.Revision || len(got.Schedule) != 5 {
			t.Fatal("missing order schedule", got.Revision, got.Schedule, got.Views)
		}
		for role, key := range map[string]string{
			"start": "scheduleStart", "end": "scheduleEnd", "duration": "scheduleDuration",
			"allDay": "scheduleAllDay", "deadline": "scheduleDeadline",
		} {
			if got.Schedule[role] != key || !got.Fields[key].ComponentOnly || len(got.Fields[key].Attributes) != 1 {
				t.Fatal("missing order component", role, got.Schedule, got.Fields[key])
			}
		}
	}
	checkOrderPresentation()
	// A stale legacy file cannot affect requests or startup.
	if err = os.MkdirAll(filepath.Join(root, filepath.Dir(path)), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(root, path), []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	if got := getView(); got.Revision != saved.Revision || !hasObject(got, "ProjectSite") {
		t.Fatal("stale file replaced catalog")
	}

	// Rebuild the HTTP surface, SQL pool, catalog and session manager. The
	// browser retains its original cookie and the target files stay in place.
	stop()
	base, stop = start(false)
	browser.base = base
	call("GET", auth+"session", "", nil, 200, &who)
	if who.SubjectID != uid {
		t.Fatal("restored session lost its durable subject")
	}
	restored := getView()
	checkActivitySettings(t, restored)
	checkOrderPresentation()
	checkProgram(restored)
	checkInvoice()
	if restored.Revision != saved.Revision || !hasObject(restored, "ProjectSite") {
		t.Fatal("published manager metadata failed to survive restart")
	}
	readSpec()
	// A color change on a populated object uses a single ordinary save.
	// Neither replacing the table nor rewriting its rows is necessary.
	siteStorage := func() (uint32, []string) {
		t.Helper()
		var file uint32
		var versions []string
		table := pgx.Identifier{migrations.Namespace, schema.ObjectTable("ProjectSite")}.Sanitize()
		query := "SELECT pg_relation_filenode(tableoid), array_agg(xmin::text ORDER BY id) FROM " + table + " GROUP BY tableoid"
		if err := pool.QueryRow(ctx, query).Scan(&file, &versions); err != nil {
			t.Fatal(err)
		}
		return file, versions
	}
	file, versions := siteStorage()
	const colored = `{"settings":{"color":"emerald"},"fields":{"title":{"type":"short_text"}}}`
	call("POST", manager, who.CSRFToken, save(restored.Revision, "ProjectSite", colored), 200, &saved)
	source, err := readSource(path)
	if err != nil {
		t.Fatal(err)
	}
	testmetadata.AssertSource(t, source, 2, []byte(colored))
	updated := getView()
	if updated.Revision == restored.Revision || updated.Revision != saved.Revision {
		t.Fatal("object color did not advance the published revision")
	}
	if !slices.ContainsFunc(updated.Objects, func(o metadata.ManagerObjectView) bool {
		return o.Key == "ProjectSite" && slices.ContainsFunc(o.Properties, func(p metadata.ManagerProperty) bool {
			return p.Path == "/settings/color" && string(p.Value) == `"emerald"`
		})
	}) {
		t.Fatal("object manager did not return the saved color")
	}
	var catalog records.ObjectCatalog
	call("GET", "/api/web/records", "", nil, 200, &catalog)
	if catalog.Revision != saved.Revision || !slices.ContainsFunc(catalog.Items, func(item records.ObjectActions) bool {
		return item.Object == "ProjectSite" && item.Color == "emerald"
	}) {
		t.Fatal("record catalog did not return the saved color")
	}
	var recordSchema records.RecordSchema
	call("GET", "/api/web/records/ProjectSite/schema", "", nil, 200, &recordSchema)
	if recordSchema.Revision != saved.Revision || recordSchema.Fields["title"].Type != "short_text" {
		t.Fatal("record schema did not retain the title field on the new revision")
	}
	if after, updatedVersions := siteStorage(); after != file || !slices.Equal(updatedVersions, versions) {
		t.Fatal("changing the object color rewrote existing records")
	}
	// Membership alone never grants access to the configuration manager.
	const invitedLogin = "member@example.com"
	key, err := accounts.IssueInvitation(ctx, iam.Principal{SubjectID: uid}, invitedLogin, time.Now().Add(time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	memberJar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	client.Jar = memberJar
	memberPassword := rand.Text()
	memberLogin := marshal(map[string]string{"login": invitedLogin, "password": memberPassword})
	call("POST", auth+"register", "", marshal(map[string]string{"login": invitedLogin, "password": memberPassword, "invitationKey": key}), 201, nil)
	call("POST", auth+"login/challenge", "", nil, 200, &challenge)
	call("POST", auth+"login", challenge.CSRFToken, memberLogin, 200, &session)
	call("GET", auth+"session", "", nil, 200, &who)
	if who.SubjectID == "" || who.SubjectID == uid || who.SubjectID == iam.SystemUserID {
		t.Fatal("invited account did not receive its own browser session")
	}
	call("GET", "/api/web/admin/acl/roles/general", "", nil, 403, nil)
	call("PUT", "/api/web/admin/acl/roles/general", session.CSRFToken, []byte(`{}`), 403, nil)
	call("GET", manager, "", nil, 403, nil)
	call("GET", transfers, "", nil, 403, nil)
	call("GET", "/api/web/admin/environment", "", nil, 403, nil)
	call("PUT", "/api/web/admin/environment", session.CSRFToken, []byte(`{}`), 403, nil)
	call("POST", manager, session.CSRFToken, save(saved.Revision, "UnpublishedByMember", spec), 403, nil)
	if _, err := readSource("definition/objects/UnpublishedByMember.json"); !os.IsNotExist(err) {
		t.Fatal("unprivileged save created an object", err)
	}
	// Share the published catalog and accounts, but give each scenario its
	// own deadline so earlier publications cannot exhaust a later request.
	run := func(name string, scenario func(*testing.T, context.Context, browserIAMClient, browserIAMClient)) {
		admin := *browser
		admin.client = &http.Client{Jar: jar, Timeout: client.Timeout}
		runBrowserScenario(t, name, admin, *browser, scenario)
	}
	run("live saved views and layout", func(t *testing.T, ctx context.Context, admin, member browserIAMClient) {
		var operator struct{ CSRFToken string }
		admin.call("GET", auth+"session", "", nil, 200, &operator)
		tab := watchWorkspace(t, admin)
		admin.call("PUT", "/api/web/tags", operator.CSRFToken, []byte(`{"version":0,"items":[{"key":"","label":"Popular","color":"blue","active":true}]}`), 200, nil)
		tab("update", "tags")
		const path = "/api/web/records/ProjectSite"
		var source struct{ Revision string }
		admin.call("GET", path+"/schema", "", nil, 200, &source)
		var layout records.Layout
		admin.call("PUT", path+"/layouts/compact", operator.CSRFToken, marshal(map[string]any{
			"revision": source.Revision, "version": 0, "fields": []string{"name"}, "content": map[string]string{"field": "name"},
		}), 200, &layout)
		tab("update", "layout")
		admin.call("DELETE", path+"/layouts/compact?version="+fmt.Sprint(layout.Version), operator.CSRFToken, nil, 204, nil)
		tab("update", "layout")
		var view records.SavedView
		admin.call("POST", path+"/views", operator.CSRFToken, []byte(`{"scope":"personal","name":"Recent","columns":[{"field":"name","width":240}]}`), 201, &view)
		tab("update", "views")
		admin.call("PUT", path+"/views/preferences", operator.CSRFToken, marshal(map[string]any{"version": 0, "favorites": []string{view.ID}}), 200, nil)
		tab("update", "views")
		admin.call("DELETE", path+"/views/"+view.ID+"?version=1", operator.CSRFToken, nil, 204, nil)
		tab("update", "views")
	})
	run("role copy", func(t *testing.T, ctx context.Context, admin, member browserIAMClient) {
		var operator struct{ CSRFToken string }
		admin.call("GET", auth+"session", "", nil, 200, &operator)
		checkRoleCopy(t, admin, member, operator.CSRFToken, session.CSRFToken, uid)
	})
	run("role publishes independent modules and grants together", func(t *testing.T, ctx context.Context, admin, member browserIAMClient) {
		var operator struct{ CSRFToken string }
		admin.call("GET", auth+"session", "", nil, 200, &operator)
		var key iam.RecordKeyGrant
		admin.call("POST", "/api/web/admin/api-keys", operator.CSRFToken, []byte(`{"name":"Workspace editor","scopes":["records:read","records:write"]}`), 201, &key)
		public := recordHTTPFixture{T: t, addr: admin.base, client: &http.Client{Timeout: client.Timeout}, key: key.Token}
		var role records.Row
		admin.call("POST", "/api/web/records/Role", operator.CSRFToken, marshal(map[string]any{"values": map[string]any{
			"key": "workspaceMember", "name": "Workspace member", "users": []map[string]string{{"id": who.SubjectID}, {"id": key.UserID}},
		}}), 201, &role)
		const endpoint = "/api/web/admin/acl/roles/workspaceMember"
		read := func(t *testing.T, admin browserIAMClient) metadata.RoleInspection {
			t.Helper()
			var view metadata.RoleInspection
			admin.call("GET", endpoint, "", nil, 200, &view)
			if view.RoleID != role.ID || len(view.Policies["ProjectSite"].AvailableScopes) == 0 || len(view.Policies["Task"].AvailableScopes) == 0 {
				t.Fatalf("missing role or supported scopes in editor for %s", role.ID)
			}
			for _, policy := range view.Policies {
				for _, grant := range policy.Grants {
					if grant.RoleID != role.ID {
						t.Fatal("editor exposed grants belonging to another role")
					}
				}
			}
			return view
		}
		assertEmptyRole(t, read(t, admin))
		member.call("GET", "/api/web/records/ProjectSite", "", nil, 403, nil)
		public.call("GET", public.recordsPath("ProjectSite"), nil, 403, nil)
		// A resource restriction is part of the role publication for both
		// transports. Toggling booking keeps the exception in the role.
		var studio records.Row
		admin.call("POST", "/api/web/records/PlanningResource", operator.CSRFToken, []byte(`{"values":{"name":"Studio","capacity":1,"kind":"place","timeZone":"UTC"}}`), 201, &studio)
		grantBooking := func(enabled bool, denied []string) {
			t.Helper()
			view := read(t, admin)
			view.Definition.Admin["tasks"]["read"] = true
			view.Definition.DeniedBookingResources = denied
			bookings := []metadata.RoleGrant{}
			if enabled {
				for _, action := range []string{"read", "create", "update", "delete", "relate"} {
					bookings = append(bookings, metadata.RoleGrant{RoleID: role.ID, Action: action, Scope: "all"})
				}
			}
			admin.call("PUT", endpoint, operator.CSRFToken, marshal(map[string]any{"revision": view.Revision, "definition": view.Definition,
				"policies": map[string][]metadata.RoleGrant{
					"PlanningResource": {{RoleID: role.ID, Action: "read", Scope: "all"}}, "Booking": bookings, "Occupancy": bookings,
				}}), 204, nil)
			if !slices.Equal(read(t, admin).Definition.DeniedBookingResources, denied) {
				t.Fatal("lost booking exception")
			}
			for _, viaAPI := range []bool{false, true} {
				var row records.Row
				if viaAPI {
					public.call("GET", public.recordsPath("PlanningResource")+"/"+studio.ID, nil, 200, &row)
				} else {
					member.call("GET", "/api/web/records/PlanningResource/"+studio.ID, "", nil, 200, &row)
				}
				if row.BookingRestricted != (!enabled || len(denied) > 0) {
					t.Fatal("wrong resource eligibility", enabled, viaAPI, row)
				}
			}
		}
		grantBooking(true, []string{studio.ID})
		grantBooking(false, []string{studio.ID})
		grantBooking(true, nil)
		// Neither transport can write a closed object. With own read, both
		// principals can create their first record but cannot see each other's.
		const collection = "/api/web/records/ProjectSite"
		publicPath := public.recordsPath("ProjectSite")
		for _, readable := range []bool{false, true} {
			view := read(t, admin)
			view.Definition.Admin["crm"]["read"] = true
			actions := []metadata.RoleGrant{{RoleID: role.ID, Action: "create", Scope: "all"}}
			status := 403
			if readable {
				actions = append(actions, metadata.RoleGrant{RoleID: role.ID, Action: "read", Scope: "own", AttributeAccess: map[string]metadata.AccessLevel{"title": metadata.AccessNone}})
				status = 201
			}
			admin.call("PUT", endpoint, operator.CSRFToken, marshal(map[string]any{
				"revision": view.Revision, "definition": view.Definition, "policies": map[string][]metadata.RoleGrant{"ProjectSite": actions, "Task": {}},
			}), 204, nil)
			if readable {
				var browserPage, apiPage records.QueryPage
				member.call("GET", collection, "", nil, 200, &browserPage)
				public.call("GET", publicPath, nil, 200, &apiPage)
				if len(browserPage.Items) != 0 || len(apiPage.Items) != 0 {
					t.Fatal("expected both actors to start with empty lists")
				}
			}
			var own, external records.Row
			member.call("POST", collection, session.CSRFToken, []byte(`{"values":{"name":"Member"}}`), status, &own)
			public.call("POST", publicPath, map[string]any{"values": map[string]any{"name": "Integration"}}, status, &external)
			if readable {
				member.call("GET", collection+"/"+own.ID, "", nil, 200, nil)
				member.call("GET", collection+"/"+external.ID, "", nil, 404, nil)
				public.call("GET", publicPath+"/"+external.ID, nil, 200, nil)
				public.call("GET", publicPath+"/"+own.ID, nil, 404, nil)
			}
		}
		// A single role grants both principals the same field permissions.
		// Each can see both titles and only its own amount, even after the
		// administrator publishes changes for a different object.
		admin.call("POST", manager, operator.CSRFToken, save(read(t, admin).Revision, "FieldInvoice", `{"fields":{
			"amount":{"type":"currency"},"memo":{"type":"short_text"},"hidden":{"type":"short_text"},
			"privateNote":{"type":"short_text","settings":{"protected":true}}
		}}`), 200, nil)
		// The manager can list a field for permissions without allowing its
		// type or settings to be inspected. Actions follow record write rules.
		var matrix metadata.ManagerView
		admin.call("GET", manager, "", nil, 200, &matrix)
		checked := 0
		for _, object := range matrix.Objects {
			for _, field := range object.Fields {
				switch object.Key + "." + field.Key {
				case "Task.name":
					if field.Open || !slices.Contains(field.GrantActions, "create") || !slices.Contains(field.GrantActions, "update") {
						t.Fatalf("missing closed task field operations: %+v", field)
					}
				case "FieldInvoice.createdAt", "ProjectCaption.caption":
					if !slices.Equal(field.GrantActions, []string{"read", "read_feed"}) {
						t.Fatalf("unexpected generated field operations: %+v", field)
					}
				default:
					continue
				}
				checked++
			}
		}
		if checked != 3 {
			t.Fatalf("manager omitted matrix fields: %d", checked)
		}
		publishRows := func(object string, rows []metadata.RoleGrant) {
			t.Helper()
			view := read(t, admin)
			admin.call("PUT", endpoint, operator.CSRFToken, marshal(map[string]any{
				"revision": view.Revision, "definition": view.Definition, "policies": map[string][]metadata.RoleGrant{object: rows},
			}), 204, nil)
		}
		publishRows("FieldInvoice", []metadata.RoleGrant{
			{RoleID: role.ID, Action: "read", Scope: "all", FieldAccess: map[string]metadata.AccessLevel{"hidden": metadata.AccessNone, "amount": metadata.AccessOwn}},
			{RoleID: role.ID, Action: "create", Scope: "all", FieldAccess: map[string]metadata.AccessLevel{"memo": metadata.AccessNone}},
			{RoleID: role.ID, Action: "update", Scope: "all", FieldAccess: map[string]metadata.AccessLevel{"name": metadata.AccessNone}},
		})
		type body = map[string]any
		callInvoice := func(api bool, method, suffix string, payload any, status int, result any) {
			t.Helper()
			if api {
				public.call(method, public.recordsPath("FieldInvoice")+suffix, payload, status, result)
				return
			}
			var data []byte
			if payload != nil {
				data = marshal(payload)
			}
			member.call(method, "/api/web/records/FieldInvoice"+suffix, session.CSRFToken, data, status, result)
		}
		invoices := map[bool]records.Row{}
		for _, api := range []bool{false, true} {
			for _, key := range []string{"hidden", "privateNote", "memo"} {
				callInvoice(api, "POST", "", body{"values": body{"name": "Denied", key: "x"}}, 403, nil)
			}
			var row records.Row
			callInvoice(api, "POST", "", body{"values": body{"name": "Invoice", "amountValue": "3.75", "amountCurrency": "USD"}}, 201, &row)
			callInvoice(api, "PATCH", "/"+row.ID, body{"version": row.Version, "values": body{"name": "Denied"}}, 403, nil)
			callInvoice(api, "PATCH", "/"+row.ID, body{"version": row.Version, "values": body{"memo": "Accepted", "amountValue": "5.25", "amountCurrency": "USD"}}, 200, &row)
			invoices[api] = row
		}
		publishRows("Task", []metadata.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "own"}})
		for api, own := range invoices {
			other := invoices[!api]
			callInvoice(api, "PATCH", "/"+other.ID, body{"version": other.Version, "values": body{"amountValue": "1", "amountCurrency": "USD"}}, 403, nil)
			check := func(row records.Row) {
				t.Helper()
				_, amount := row.Values["amountValue"]
				_, currency := row.Values["amountCurrency"]
				if row.Values["name"] != "Invoice" || amount != (row.ID == own.ID) || amount != currency || amount && row.Values["amountValue"] != "5.25" {
					t.Fatalf("incorrect invoice projection for API=%t: %+v", api, row)
				}
			}
			var page records.QueryPage
			callInvoice(api, "POST", "/query", body{"fields": []string{"name", "amount"}}, 200, &page)
			if len(page.Items) != 2 {
				t.Fatalf("expected both invoices on the page, got %d", len(page.Items))
			}
			for _, item := range page.Items {
				check(item)
				var card records.Row
				callInvoice(api, "GET", "/"+item.ID, nil, 200, &card)
				check(card)
			}
		}
		t.Run("object and field access share the role publication", func(t *testing.T) {
			// Two administrators use distinct browser sessions on the same
			// disposable server. All assertions go through the HTTP contracts.
			const login = "invoice.admin"
			password := rand.Text()
			verifier, err := iam.HashPassword(ctx, password)
			if err != nil {
				t.Fatal(err)
			}
			if err := accounts.WithRegistrationLock(ctx, func(tx iam.RegistrationTx) error {
				return tx.CreateAdministrator(ctx, iam.RegistrationIdentity{Login: login, Name: "Invoice admin"}, verifier)
			}); err != nil {
				t.Fatal(err)
			}
			otherJar, err := cookiejar.New(nil)
			if err != nil {
				t.Fatal(err)
			}
			second := admin
			second.t, second.client = t, &http.Client{Jar: otherJar, Timeout: client.Timeout}
			var challenge, editor struct{ CSRFToken string }
			second.call("POST", auth+"login/challenge", "", nil, 200, &challenge)
			second.call("POST", auth+"login", challenge.CSRFToken, marshal(body{"login": login, "password": password}), 200, &editor)
			var extra records.Row
			admin.call("POST", "/api/web/records/Role", operator.CSRFToken, marshal(body{"values": body{
				"key": "invoiceReaders", "name": "Invoice readers", "users": []body{{"id": who.SubjectID}, {"id": key.UserID}},
			}}), 201, &extra)

			const path = "/api/web/admin/acl/FieldInvoice"
			edit := func() metadata.ACLView {
				t.Helper()
				var view metadata.ACLView
				second.call("GET", path, "", nil, 200, &view)
				if view.DefaultRoleID != metadata.GeneralRoleID || len(grantsForRole(view.ObjectACL, metadata.GeneralRoleID)) == 0 {
					t.Fatal("object editor lost General")
				}
				if !reflect.DeepEqual(grantsForRole(view.ObjectACL, role.ID), read(t, admin).Policies["FieldInvoice"].Grants) {
					t.Fatal("role and object projections differ")
				}
				return view
			}
			checkAmount := func(visible bool) {
				t.Helper()
				for api := range invoices {
					var row records.Row
					callInvoice(api, "GET", "/"+invoices[!api].ID, nil, 200, &row)
					_, present := row.Values["amountValue"]
					if present != visible || row.Values["name"] != "Invoice" {
						t.Fatalf("wrong field access for API=%t: %v", api, row.Values)
					}
				}
			}
			before := edit()
			// Save two roles in a single object replacement. Only the second
			// role now allows the amount on another user's invoice.
			general := grantsForRole(before.ObjectACL, metadata.GeneralRoleID)
			batch := before
			batch.Grants = append(general,
				metadata.RoleGrant{RoleID: role.ID, Action: "read", Scope: "all", FieldAccess: map[string]metadata.AccessLevel{"amount": metadata.AccessNone}},
				metadata.RoleGrant{RoleID: extra.ID, Action: "read", Scope: "all", Fields: []string{"amount"}})
			admin.call("PUT", path, operator.CSRFToken, marshal(batch), 204, nil)
			updated := edit()
			if !reflect.DeepEqual(metadata.CanonicalACL(updated.ObjectACL), metadata.CanonicalACL(batch.ObjectACL)) {
				t.Fatal("object replacement changed an untouched grant")
			}
			second.call("PUT", path, editor.CSRFToken, marshal(before), 409, nil)
			invalid := updated
			invalid.Grants = append(general, metadata.RoleGrant{RoleID: role.ID, Action: "read", Scope: "own"},
				metadata.RoleGrant{RoleID: extra.ID, Action: "read", Scope: "all", Fields: []string{"unknown"}})
			second.call("PUT", path, editor.CSRFToken, marshal(invalid), 400, nil)
			invalid.Grants = grantsForRole(updated.ObjectACL, role.ID)
			second.call("PUT", path, editor.CSRFToken, marshal(invalid), 403, nil)
			if !reflect.DeepEqual(edit(), updated) {
				t.Fatal("rejected change published part of the draft")
			}
			checkAmount(true)
			for i, grant := range updated.Grants {
				if grant.RoleID == extra.ID {
					updated.Grants[i].FieldAccess = map[string]metadata.AccessLevel{"amount": metadata.AccessNone}
				}
			}
			second.call("PUT", path, editor.CSRFToken, marshal(updated), 204, nil)
			checkAmount(false)
			publishRows("FieldInvoice", []metadata.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}})
			edit()
			checkAmount(true)
			admin.call("PATCH", "/api/web/records/Role/"+extra.ID, operator.CSRFToken,
				marshal(body{"version": extra.Version, "values": body{"users": []body{}}}), 200, nil)
		})
		grants := []metadata.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}
		var site records.Row
		admin.call("POST", "/api/web/records/ProjectSite", operator.CSRFToken, []byte(`{"values":{"name":"Workspace fixture"}}`), 201, &site)
		changes := watchWorkspace(t, member)
		for _, enabled := range [][2]bool{{true, true}, {true, false}, {false, true}, {false, false}} {
			base := read(t, admin)
			base.Definition.Admin["crm"]["read"] = enabled[0]
			base.Definition.Admin["tasks"]["read"] = enabled[1]
			base.Definition.Settings["schema"] = metadata.SectionAccess{Read: true, DenyRead: []string{"catalogs", "localization"}}
			command := map[string]any{"revision": base.Revision, "definition": base.Definition,
				"policies": map[string][]metadata.RoleGrant{"ProjectSite": grants, "Task": grants}}
			admin.call("PUT", endpoint, operator.CSRFToken, marshal(command), 204, nil)
			changes("resync")
			current := read(t, admin)
			for object, allowed := range map[string]bool{"ProjectSite": enabled[0], "Task": enabled[1]} {
				if !slices.EqualFunc(current.Policies[object].Grants, grants, func(a, b metadata.RoleGrant) bool {
					return a.RoleID == b.RoleID && a.Action == b.Action && a.Scope == b.Scope
				}) {
					t.Fatalf("module switch lost %s grants", object)
				}
				status := 403
				if allowed {
					status = 200
				}
				member.call("GET", "/api/web/records/"+object+"/schema", "", nil, status, nil)
				public.call("GET", public.recordsPath(object)+"/schema", nil, status, nil)
				if object == "ProjectSite" {
					member.call("GET", "/api/web/records/ProjectSite/"+site.ID, "", nil, status, nil)
					public.call("GET", public.recordsPath(object)+"/"+site.ID, nil, status, nil)
				}
			}
			var results records.SearchPage
			member.call("POST", "/api/web/search", session.CSRFToken, []byte(`{"search":"Workspace fixture"}`), 200, &results)
			if slices.ContainsFunc(results.Items, func(item records.SearchItem) bool { return item.Row.ID == site.ID }) != enabled[0] {
				t.Fatal("search did not follow CRM access")
			}
			var workspace struct {
				AdminActions map[string][]string
				ACLRevision  int64
			}
			member.call("GET", "/api/web/workspace", "", nil, 200, &workspace)
			if workspace.ACLRevision == 0 || slices.Contains(workspace.AdminActions["crm"], "read") != enabled[0] || slices.Contains(workspace.AdminActions["tasks"], "read") != enabled[1] {
				t.Fatal("workspace did not follow module grants")
			}
			member.call("GET", "/api/web/profile", "", nil, 200, nil)
			member.call("GET", auth+"session", "", nil, 200, nil)
			var delegated metadata.ManagerView
			member.call("GET", manager, "", nil, 200, &delegated)
			for _, object := range delegated.Objects {
				for _, field := range object.Fields {
					if len(field.GrantActions) != 0 {
						t.Fatal("delegated metadata view exposed role editor operations")
					}
				}
			}
		}
		// A malformed grant, a different role, or a stale revision must
		// reject the entire edit, including a valid module change.
		before := read(t, admin)
		before.Definition.Admin["tasks"]["read"] = true
		for _, invalid := range []any{
			[]metadata.RoleGrant{{RoleID: metadata.GeneralRoleID, Action: "read", Scope: "all"}},
			[]metadata.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "unknown"}},
			[]metadata.RoleGrant{{RoleID: role.ID, Action: "archive", Scope: "all"}},
			[]metadata.RoleGrant{{RoleID: role.ID, Action: "restore", Scope: "all"}},
			[]map[string]any{{"roleId": role.ID, "action": "read", "scope": "all", "fields": nil}},
		} {
			change := map[string]any{"revision": before.Revision, "definition": before.Definition,
				"policies": map[string]any{"Task": []metadata.RoleGrant{}, "ProjectSite": invalid}}
			admin.call("PUT", endpoint, operator.CSRFToken, marshal(change), 400, nil)
			if read(t, admin).Revision != before.Revision {
				t.Fatal("invalid role change committed partially")
			}
		}
		massEdit := read(t, admin)
		massEdit.Definition.Objects.Actions["read"] = "own"
		admin.call("PUT", endpoint, operator.CSRFToken, marshal(map[string]any{
			"revision": massEdit.Revision, "definition": massEdit.Definition,
		}), 400, nil)
		if read(t, admin).Revision != before.Revision {
			t.Fatal("a role edit changed object defaults")
		}
		// Another editor grants module access. The stale edit must not undo it.
		other := read(t, admin)
		other.Definition.Admin["crm"]["read"] = true
		admin.call("PUT", endpoint, operator.CSRFToken, marshal(other.RoleView), 204, nil)
		admin.call("PUT", endpoint, operator.CSRFToken, marshal(map[string]any{"revision": before.Revision, "definition": before.Definition,
			"policies": map[string]any{"Task": []metadata.RoleGrant{}}}), 409, nil)
		// Exercise revocation under its own request budget after the
		// independent publication and field-access scenarios.
		runBrowserScenario(t, "revoke delegated access", admin, member, func(t *testing.T, ctx context.Context, admin, member browserIAMClient) {
			base := read(t, admin)
			if base.Definition.Admin["tasks"]["read"] || len(base.Policies["Task"].Grants) != 1 {
				t.Fatal("stale role change committed partially")
			}
			if !base.Definition.Admin["crm"]["read"] {
				t.Fatal("editor did not show effective module grant")
			}
			admin.call("POST", endpoint+"/copy", operator.CSRFToken, marshal(map[string]string{
				"revision": base.Revision, "key": "overrideReader", "name": "Override reader",
			}), 201, nil)
			base = read(t, admin)
			base.Definition.Admin["crm"]["read"] = false
			command := map[string]any{"revision": base.Revision, "definition": base.Definition}
			admin.call("PUT", endpoint, operator.CSRFToken, marshal(command), 204, nil)
			member.call("GET", "/api/web/records/ProjectSite/schema", "", nil, 403, nil)
			var inherited metadata.RoleInspection
			admin.call("GET", "/api/web/admin/acl/roles/overrideReader", "", nil, 200, &inherited)
			if !inherited.Definition.Admin["crm"]["read"] {
				t.Fatal("role copy lost an effective module override")
			}
			denied := read(t, admin)
			for name := range denied.Definition.Settings {
				denied.Definition.Settings[name] = metadata.SectionAccess{}
			}
			for _, resource := range []string{"crm", "tasks", "sharedFilters"} {
				actions := denied.Definition.Admin[resource]
				for action := range actions {
					actions[action] = false
				}
			}
			admin.call("PUT", endpoint, operator.CSRFToken, marshal(denied.RoleView), 204, nil)
			var workspace struct{ AdminActions map[string][]string }
			member.call("GET", "/api/web/workspace", "", nil, 200, &workspace)
			if workspace.AdminActions == nil || len(workspace.AdminActions) != 0 {
				t.Fatal("explicitly disabled modules must be distinct from a missing workspace snapshot")
			}
			link := fmt.Sprintf("/api/web/records/Role/%s/relations/users/User/%s?version=%d", role.ID, who.SubjectID, role.Version)
			admin.call("DELETE", link, operator.CSRFToken, nil, 204, nil)
			admin.call("DELETE", "/api/web/admin/api-keys/"+key.ID, operator.CSRFToken, nil, 204, nil)
		})
	})
	run("calendar retains records in trash and restores interval separately from deadline", func(t *testing.T, ctx context.Context, admin, member browserIAMClient) {
		var operator struct{ CSRFToken string }
		admin.call("GET", auth+"session", "", nil, 200, &operator)
		token := operator.CSRFToken
		const collection = "/api/web/records/Visit"
		toggle := func(enabled bool) {
			t.Helper()
			var view metadata.ManagerView
			admin.call("GET", manager, "", nil, 200, &view)
			doc := fmt.Sprintf(`{"settings":{"calendarEnabled":%t}}`, enabled)
			admin.call("POST", manager, token, save(view.Revision, "Visit", doc), 200, nil)
			var schema records.RecordSchema
			admin.call("GET", collection+"/schema", "", nil, 200, &schema)
			if schema.Views == nil || schema.Views.CalendarEnabled == nil || *schema.Views.CalendarEnabled != enabled ||
				enabled && len(schema.Schedule) != 5 || !enabled && (len(schema.Schedule) != 0 || schema.Views.ScheduleStartField != "") {
				t.Fatalf("wrong calendar projection: %+v %v", schema.Views, schema.Schedule)
			}
		}
		toggle(true)
		const begin = "2026-11-02T00:00:00Z"
		const end = "2026-11-03T00:00:00Z"
		const due = "2026-11-07T11:00:00Z"
		values := map[string]any{"name": "Conference", "scheduleStart": begin, "scheduleEnd": end, "scheduleDeadline": due, "scheduleDuration": 86400, "scheduleAllDay": true}
		var row records.Row
		admin.call("POST", collection, token, marshal(map[string]any{"values": values}), 201, &row)
		admin.call("DELETE", fmt.Sprintf("%s/%s?version=%d", collection, row.ID, row.Version), token, nil, 204, nil)
		toggle(false)
		var source struct{ Objects map[string]metadata.Object }
		admin.call("POST", "/api/web/admin/configuration/export", token, []byte(`{"objects":["Visit"],"sourceOnly":true}`), 200, &source)
		for key := range values {
			if key == "name" {
				continue
			}
			field := source.Objects["Visit"].Fields[key]
			if field.Inactive() || string(field.Settings["hidden"]) != "true" {
				t.Fatal("filled calendar field was not hidden", key, field)
			}
		}
		toggle(true)
		admin.call("POST", collection+"/trash/"+row.ID+"/restore", token, marshal(map[string]any{"version": row.Version + 1}), 200, nil)
		var result records.Row
		admin.call("GET", collection+"/"+row.ID, "", nil, 200, &result)
		for key, want := range values {
			if fmt.Sprint(result.Values[key]) != fmt.Sprint(want) {
				t.Fatalf("%s: %v, want %v", key, result.Values[key], want)
			}
		}
		var page presentation.CalendarPage
		request := presentation.Calendar{From: "2026-11-02", To: "2026-11-03", TimeZone: "UTC", Sources: []presentation.Source{{
			Object: "Visit", Query: records.Query{Fields: []string{"name"}}, StartField: "scheduleStart", EndField: "scheduleEnd", AllDayField: "scheduleAllDay", DurationField: "scheduleDuration",
		}}}
		admin.call("POST", "/api/web/presentation/calendar", token, marshal(request), 200, &page)
		if len(page.Items) != 1 || !page.Items[0].AllDay || page.Items[0].Row.ID != row.ID {
			t.Fatal(page)
		}
	})
	run("group rights for a creator without groups", func(t *testing.T, ctx context.Context, admin, member browserIAMClient) {
		creator, peer := member, member
		peerJar, err := cookiejar.New(nil)
		if err != nil {
			t.Fatal(err)
		}
		peer.client = &http.Client{Jar: peerJar, Timeout: client.Timeout}

		const peerLogin = "group-peer@example.com"
		peerInvite, err := accounts.IssueInvitation(ctx, iam.Principal{SubjectID: uid}, peerLogin, time.Now().Add(time.Hour))
		if err != nil {
			t.Fatal(err)
		}
		password := rand.Text()
		peer.call("POST", auth+"register", "", marshal(map[string]string{"login": peerLogin, "password": password, "invitationKey": peerInvite}), 201, nil)
		var challenge struct{ CSRFToken string }
		peer.call("POST", auth+"login/challenge", "", nil, 200, &challenge)
		peer.call("POST", auth+"login", challenge.CSRFToken, marshal(map[string]string{"login": peerLogin, "password": password}), 200, nil)
		var peerSession, adminSession struct{ SubjectID, CSRFToken string }
		peer.call("GET", auth+"session", "", nil, 200, &peerSession)
		admin.call("GET", auth+"session", "", nil, 200, &adminSession)
		for _, id := range []string{who.SubjectID, peerSession.SubjectID} {
			var row records.Row
			admin.call("GET", "/api/web/records/User/"+id, "", nil, 200, &row)
			assertLinks(t, row, "groups", nil)
		}

		const name = "GroupProposal"
		const collection = "/api/web/records/" + name
		const acl = "/api/web/admin/acl/" + name
		var policy metadata.ACLView
		admin.call("GET", "/api/web/admin/acl/ProjectSite", "", nil, 200, &policy)
		if slices.Contains(policy.AvailableScopes, "group") {
			t.Fatal("group offered without a Group relation")
		}
		var view metadata.ManagerView
		admin.call("GET", manager, "", nil, 200, &view)
		admin.call("POST", manager, adminSession.CSRFToken, save(view.Revision, name, `{"settings":{"assigneeEnabled":true,"groupEnabled":true},"fields":{"teams":{"type":"relation_many"}},"relations":{"teams":{"targets":["Group"]}}}`), 200, nil)
		admin.call("GET", acl, "", nil, 200, &policy)
		if !slices.Contains(policy.AvailableScopes, "group") {
			t.Fatal("group missing for M:M Group relation")
		}

		var role records.Row
		admin.call("POST", "/api/web/records/Role", adminSession.CSRFToken, []byte(fmt.Sprintf(`{"values":{"key":"groupContributor","name":"Group contributor","users":[{"id":%q},{"id":%q}]}}`, who.SubjectID, peerSession.SubjectID)), 201, &role)
		const rolePath = "/api/web/admin/acl/roles/groupContributor"
		var inspection metadata.RoleInspection
		admin.call("GET", rolePath, "", nil, 200, &inspection)
		inspection.Definition.Admin["crm"]["read"] = true
		admin.call("PUT", rolePath, adminSession.CSRFToken, marshal(map[string]any{
			"revision": inspection.Revision, "definition": inspection.Definition,
			"policies": map[string][]metadata.RoleGrant{"User": {{RoleID: role.ID, Action: "read", Scope: "all"}}},
		}), 204, nil)
		admin.call("GET", acl, "", nil, 200, &policy)
		policy.Grants = append(grantsForRole(policy.ObjectACL, metadata.GeneralRoleID),
			metadata.RoleGrant{RoleID: role.ID, Action: "create", Scope: "group"},
			metadata.RoleGrant{RoleID: role.ID, Action: "read", Scope: "group"})
		admin.call("PUT", acl, adminSession.CSRFToken, marshal(policy), 204, nil)
		var created, fetched records.Row
		creator.call("POST", collection, session.CSRFToken, []byte(`{"values":{"name":"Proposal"}}`), 201, &created)
		creator.call("GET", collection+"/"+created.ID, "", nil, 200, &fetched)
		if !records.ValidID(created.ID) || fetched.ID != created.ID || fetched.Values["name"] != "Proposal" {
			t.Fatalf("creator cannot read their saved record: %#v", fetched)
		}
		assertLinks(t, fetched, "teams", nil)
		peer.call("GET", collection+"/"+created.ID, "", nil, 404, nil)
		var own, other struct{ Items []records.Row }
		creator.call("GET", collection, "", nil, 200, &own)
		peer.call("GET", collection, "", nil, 200, &other)
		if len(own.Items) != 1 || own.Items[0].ID != created.ID || len(other.Items) != 0 {
			t.Fatalf("unexpected group-scoped lists: creator=%v peer=%v", own.Items, other.Items)
		}
		testLiveUpdates(t, admin, creator, peer, created)

		// Group grants include the creator and the current assignee. An
		// unrelated relation to Group must never replace a disabled one.
		membership := watchWorkspace(t, peer)
		var team, assigned, shared, mine records.Row
		admin.call("POST", "/api/web/records/Group", adminSession.CSRFToken, marshal(map[string]any{"values": map[string]any{
			"name": "Proposal editors", "users": []map[string]string{{"id": peerSession.SubjectID}},
		}}), 201, &team)
		membership("resync", "profile") // The inverse link also advances the User version.
		links := []map[string]string{{"id": team.ID}}
		admin.call("POST", collection, adminSession.CSRFToken, marshal(map[string]any{"values": map[string]any{
			"name": "Assigned", "assigneeId": peerSession.SubjectID,
		}}), 201, &assigned)
		admin.call("POST", collection, adminSession.CSRFToken, marshal(map[string]any{"values": map[string]any{
			"name": "Shared", "group": links, "teams": links,
		}}), 201, &shared)
		peer.call("POST", collection, peerSession.CSRFToken, []byte(`{"values":{"name":"Own"}}`), 201, &mine)
		inTrash := false
		change := func(assignee, group bool) {
			t.Helper()
			var source struct{ Objects map[string]metadata.Object }
			admin.call("POST", "/api/web/admin/configuration/export", adminSession.CSRFToken, []byte(`{"objects":["GroupProposal"],"sourceOnly":true}`), 200, &source)
			doc := source.Objects[name]
			doc.Settings["assigneeEnabled"] = marshal(assignee)
			doc.Settings["groupEnabled"] = marshal(group)
			admin.call("GET", manager, "", nil, 200, &view)
			admin.call("POST", manager, adminSession.CSRFToken, save(view.Revision, name, string(marshal(doc))), 200, nil)
			var current metadata.ACLView
			admin.call("GET", acl, "", nil, 200, &current)
			if slices.Contains(current.AvailableScopes, "group") != group || !slices.ContainsFunc(current.Grants, func(g metadata.RoleGrant) bool {
				return g.RoleID == role.ID && g.Scope == "group" && g.Action == "read"
			}) {
				t.Fatal("lost group scope or rewrote role", current)
			}
			var updated struct{ Objects map[string]metadata.Object }
			admin.call("POST", "/api/web/admin/configuration/export", adminSession.CSRFToken, []byte(`{"objects":["GroupProposal"],"sourceOnly":true}`), 200, &updated)
			for key, enabled := range map[string]bool{"assignee": assignee, "group": group} {
				field := updated.Objects[name].Fields[key]
				if field.Inactive() || (string(field.Settings["hidden"]) == "true") == enabled {
					t.Fatal("filled field must remain installed", key, field)
				}
			}
			for id, enabled := range map[string]bool{mine.ID: true, assigned.ID: assignee && !inTrash, shared.ID: group && !inTrash} {
				status := 404
				if enabled {
					status = 200
				}
				peer.call("GET", collection+"/"+id, "", nil, status, nil)
			}
		}
		change(true, false)
		// Saving another action through the role editor must preserve the
		// existing group grants without offering that scope for a new one.
		admin.call("GET", rolePath, "", nil, 200, &inspection)
		current := inspection.Policies[name]
		if slices.Contains(current.AvailableScopes, "group") || current.GroupField != "" {
			t.Fatal("role editor still offered the disabled group")
		}
		savePermission := func(scope string, status int) {
			t.Helper()
			grants := append(slices.Clone(current.Grants), metadata.RoleGrant{RoleID: role.ID, Action: "comment", Scope: scope})
			admin.call("PUT", rolePath, adminSession.CSRFToken, marshal(map[string]any{
				"revision": inspection.Revision, "definition": inspection.Definition,
				"policies": map[string][]metadata.RoleGrant{name: grants},
			}), status, nil)
		}
		savePermission("group", 400)
		savePermission("own", 204)
		change(false, false)
		change(false, true)
		change(true, true)
		// Only the two retained rows now carry ownership values.
		for _, row := range []records.Row{assigned, shared} {
			admin.call("DELETE", fmt.Sprintf("%s/%s?version=%d", collection, row.ID, row.Version), adminSession.CSRFToken, nil, 204, nil)
		}
		inTrash = true
		change(false, false)
		change(true, true)
		for _, row := range []records.Row{assigned, shared} {
			admin.call("POST", collection+"/trash/"+row.ID+"/restore", adminSession.CSRFToken, marshal(map[string]any{"version": row.Version + 1}), 200, nil)
		}
		var restored records.Row
		admin.call("GET", collection+"/"+assigned.ID, "", nil, 200, &restored)
		if restored.Values["assigneeId"] != peerSession.SubjectID {
			t.Fatal("lost assignee", restored)
		}
		admin.call("GET", collection+"/"+shared.ID, "", nil, 200, &restored)
		assertLinks(t, restored, "group", map[string]string{team.ID: "Proposal editors"})
	})
	run("paired relation settings survive republication", func(t *testing.T, ctx context.Context, admin, member browserIAMClient) {
		var operator struct{ CSRFToken string }
		admin.call("GET", auth+"session", "", nil, 200, &operator)
		var view metadata.ManagerView
		admin.call("GET", manager, "", nil, 200, &view)
		type body = map[string]any
		companies := body{"targets": []string{"Business"}}
		contacts := body{"targets": []string{"Person"}, "inverseOf": "companies"}
		for _, enabled := range []bool{false, true, false} {
			// An old pair can omit cascadeDelete entirely. A later explicit
			// false must survive exactly like that original default.
			if enabled || companies["cascadeDelete"] != nil {
				companies["cascadeDelete"] = enabled
			}
			contacts["cascadeDelete"] = !enabled
			definition := func(key string, link body, create bool) body {
				return body{"fields": body{key: body{"type": "relation_many", "settings": body{"allowCreateRelation": create}}}, "relations": body{key: link}}
			}
			objects := body{"Business": definition("contacts", contacts, enabled), "Person": definition("companies", companies, !enabled)}
			admin.call("POST", manager, operator.CSRFToken, marshal(body{"revision": view.Revision, "objects": objects}), 200, nil)
			for range 2 {
				if err := publish(ctx); err != nil {
					t.Fatal(err)
				}
			}
			view = metadata.ManagerView{}
			admin.call("GET", manager, "", nil, 200, &view)
			check := func(object, key string, create, cascade bool) {
				t.Helper()
				var schema records.RecordSchema
				admin.call("GET", "/api/web/records/"+object+"/schema", "", nil, 200, &schema)
				field := schema.Fields[key]
				if string(field.Settings["allowCreateRelation"]) != fmt.Sprint(create) || (len(field.CreateTargets) != 0) != create {
					t.Fatalf("wrong creation direction on %s.%s: %+v", object, key, field)
				}
				if !field.EditCreation {
					t.Fatalf("layout cannot edit %s.%s", object, key)
				}
				for _, item := range view.Objects {
					if item.Key != object {
						continue
					}
					for _, summary := range item.Fields {
						if summary.Key != key {
							continue
						}
						for _, p := range summary.Properties {
							var relation metadata.Relation
							if p.Path == "/relation" && p.Editable && json.Unmarshal(p.Value, &relation) == nil && relation.CascadeDelete == cascade {
								return
							}
						}
					}
				}
				t.Fatalf("missing editable cascade on %s.%s", object, key)
			}
			check("Person", "companies", !enabled, enabled)
			check("Business", "contacts", enabled, !enabled)
		}
	})
	run("theme defaults and personal preferences", func(t *testing.T, ctx context.Context, admin, member browserIAMClient) {
		testBrowserThemes(t, admin, member)
		testBrowserPush(t, admin, member)
		testBrowserProfiles(t, admin, member)
	})
	run("CRM and personal time zones across sessions", func(t *testing.T, ctx context.Context, admin, member browserIAMClient) {
		testBrowserTimeZones(t, admin, member, credentials, memberLogin)
	})
	run("delegated administrative settings", func(t *testing.T, ctx context.Context, admin, member browserIAMClient) {
		testDelegatedSettings(t, admin, member, publish)
	})
	// Keep the extra pipeline object out of earlier role and schema publications.
	run("kanban stage and catalog publication", func(t *testing.T, ctx context.Context, admin, member browserIAMClient) {
		var operator struct{ CSRFToken string }
		admin.call("GET", auth+"session", "", nil, 200, &operator)
		var view struct{ Revision string }
		admin.call("GET", manager, "", nil, 200, &view)
		const baseGraph = `"field":"phase","key":"main","selector":"flow",
			"stages":[{"key":"new","kind":"start"},{"key":"won","kind":"success"},{"key":"lost","kind":"failure"}],
			"transitions":[{"from":"new","to":"won"},{"from":"new","to":"lost"}]`
		const original = `{"fields":{"phase":{"type":"enum","settings":{"options":["new","won","lost"]}},
			"flow":{"type":"enum","settings":{"options":["main","service"],"defaultValue":"main"}}},
			"settings":{"pipeline":{` + baseGraph + `,"alternatives":[{"key":"service",
			"stages":[{"key":"new","kind":"start"},{"key":"won","kind":"success"},{"key":"lost","kind":"failure"}],
			"transitions":[{"from":"new","to":"won"},{"from":"new","to":"lost"}]}]}}}`
		admin.call("POST", manager, operator.CSRFToken, save(view.Revision, "LaneTest", original), 200, &view)
		const path = "/api/web/records/LaneTest/schema"
		read := func() records.RecordSchema {
			var model records.RecordSchema
			admin.call("GET", path, "", nil, 200, &model)
			return model
		}
		before := read()
		var phase struct{ CatalogID string }
		if err := json.Unmarshal(before.Fields["phase"].Settings["optionSource"], &phase); err != nil || phase.CatalogID == "" {
			t.Fatal("missing phase catalog", err)
		}
		const revised = `{"fields":{"phase":{"type":"enum","settings":{"optionSource":%s}},
			"flow":{"type":"enum","settings":{"optionSource":%s,"defaultValue":"main"}}},
			"settings":{"pipeline":{` + baseGraph + `,"alternatives":[{"key":"service",
			"stages":[{"key":"new","kind":"start"},{"key":"review","kind":"normal","wip":3},{"key":"won","kind":"success"},{"key":"lost","kind":"failure"}],
			"transitions":[{"from":"new","to":"won"},{"from":"new","to":"lost"},{"from":"new","to":"review"}]}]}}}`
		updated := fmt.Sprintf(revised, before.Fields["phase"].Settings["optionSource"], before.Fields["flow"].Settings["optionSource"])
		change := marshal(map[string]any{
			"revision": before.Revision, "objects": map[string]json.RawMessage{"LaneTest": json.RawMessage(updated)},
			"catalogOptions": map[string]json.RawMessage{phase.CatalogID: json.RawMessage(`["new","won","lost",{"key":"review","label":"Review","color":"lime"}]`)},
		})
		var preview struct{ Candidate string }
		admin.call("POST", manager+"/preview", operator.CSRFToken, change, 200, &preview)
		if preview.Candidate == "" || read().Revision != before.Revision {
			t.Fatal("preview changed the live schema")
		}
		admin.call("POST", manager, operator.CSRFToken, change, 200, &view)
		admin.call("POST", manager, operator.CSRFToken, change, 409, nil)
		after := read()
		if after.Revision != preview.Candidate || len(after.Pipelines) != 2 || !reflect.DeepEqual(after.Pipelines[0], before.Pipelines[0]) ||
			!slices.Equal(after.Pipelines[1].Stages, []string{"new", "review", "won", "lost"}) ||
			!bytes.Contains(after.Fields["phase"].Settings["options"], []byte(`"lime"`)) {
			t.Fatal("catalog and selected pipeline diverged", after.Pipelines, after.Fields["phase"].Settings)
		}
	})
	run("password admission and administrative reset", func(t *testing.T, ctx context.Context, admin, member browserIAMClient) {
		testLoginRestrictions(t, admin, member, credentials, memberLogin, uid)
	})
	run("changed identity type invalidates existing sessions", func(t *testing.T, ctx context.Context, admin, member browserIAMClient) {
		// An existing browser cookie cannot continue authenticating a User whose
		// stored identity type no longer permits browser login.
		tag, err := pool.Exec(ctx, fmt.Sprintf("UPDATE %s SET %s='api' WHERE id=$1", users, schema.AttributeColumn("userType")), who.SubjectID)
		if err != nil || tag.RowsAffected() != 1 {
			t.Fatal("change account type", err)
		}
		member.call("GET", auth+"session", "", nil, 401, nil)
		member.call("GET", manager, "", nil, 401, nil)
	})

}

// browserIAMClient exercises the actual listener. The fixture configures its
// immediate loopback peer as the reverse proxy to represent distinct clients.
type browserIAMClient struct {
	t                     *testing.T
	ctx                   context.Context
	base, origin, address string
	client                *http.Client
}

// A nested scenario keeps both cookie jars but gets its own request deadline.
func runBrowserScenario(t *testing.T, name string, admin, member browserIAMClient, scenario func(*testing.T, context.Context, browserIAMClient, browserIAMClient)) {
	t.Helper()
	t.Run(name, func(t *testing.T) {
		ctx, cancel := context.WithTimeout(t.Context(), 45*time.Second)
		defer cancel()
		admin.ctx, admin.t = ctx, t
		member.ctx, member.t = ctx, t
		scenario(t, ctx, admin, member)
	})
}

func (b *browserIAMClient) call(method, path, csrf string, body []byte, want int, out any) http.Header {
	b.t.Helper()
	req, err := http.NewRequestWithContext(b.ctx, method, b.base+path, bytes.NewReader(body))
	if err != nil {
		b.t.Fatal(err)
	}
	req.Header.Set("Origin", b.origin)
	req.Header.Set("X-Forwarded-For", b.address)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if csrf != "" {
		req.Header.Set("X-CSRF-Token", csrf)
	}
	resp, err := b.client.Do(req)
	if err != nil {
		b.t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != want {
		b.t.Fatalf("%s %s returned %d, want %d", method, path, resp.StatusCode, want)
	}
	if out != nil {
		if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
			b.t.Fatal(err)
		}
	} else if _, err := io.Copy(io.Discard, resp.Body); err != nil {
		b.t.Fatal(err)
	}
	return resp.Header
}

func TestResourcePolicySourcesSurvivePublisherRestart(t *testing.T) {
	pool := testmetadata.Database(t)
	ctx := t.Context()
	conn := pool.Config().ConnConfig
	cfg := config.PostgresConfig{User: conn.User, Password: conn.Password, Host: conn.Host, Port: int(conn.Port), Database: conn.Database}
	root, state := t.TempDir(), filepath.Join(t.TempDir(), "state")
	const admin = "acl/admin/metadata.json"
	const files = "acl/files/logs.json"
	write := func(path, data string) {
		t.Helper()
		full := filepath.Join(root, filepath.FromSlash(path))
		if err := os.MkdirAll(filepath.Dir(full), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	run := func(wantAdminRevision int, allowUpdate bool) {
		t.Helper()
		db, err := postgres.Open(ctx, cfg)
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		service := databaseCatalogService(root, state, db)
		if err := service.Publish(ctx); err != nil {
			t.Fatal(err)
		}
		c := service.Snapshot()
		digest, sources, err := db.CatalogSourceFiles(ctx)
		if err != nil || c == nil || digest != c.Digest() {
			t.Fatalf("inconsistent active publication: digest %q, err %v", digest, err)
		}
		for path, rev := range map[string]int{admin: wantAdminRevision, files: 1} {
			b := c.SourceFiles()[path]
			var header struct{ FormatVersion, RevisionVersion int }
			if err = json.Unmarshal(b, &header); err != nil || header.FormatVersion != 1 || header.RevisionVersion != rev || !bytes.Equal(b, sources[path]) {
				t.Fatalf("source %s: header %+v, want revision %d, cached bytes match %t, err %v", path, header, rev, bytes.Equal(b, sources[path]), err)
			}
		}
		actor := access.Membership{Roles: map[string]bool{metadata.GeneralRoleID: true}}
		if !c.AllowsResource("files", "logs", "read", actor) || !c.AllowsResource("admin", "metadata", "read", actor) || c.AllowsResource("admin", "metadata", "update", actor) != allowUpdate {
			t.Fatal("unexpected permissions in active catalog")
		}
	}
	write(admin, `{"general":{"read":{}}}`)
	write(files, `{"general":{"read":{}}}`)
	run(1, false)
	write(admin, `{"general":{"read":{},"update":{}}}`)
	run(1, false)
	// Neither a manual change nor a damaged legacy source can expand access.
	write(files, "{broken")
	run(1, false)
}

func checkActivitySettings(t *testing.T, view metadata.ManagerView) {
	t.Helper()
	for _, object := range view.Objects {
		if object.Key != "Activity" {
			continue
		}
		property := func(properties []metadata.ManagerProperty, key string) json.RawMessage {
			for _, property := range properties {
				if property.Path == "/settings/"+key {
					return property.Value
				}
			}
			t.Fatalf("missing setting %s", key)
			return nil
		}
		for _, key := range []string{"priorityEnabled", "calendarEnabled"} {
			if string(property(object.Properties, key)) != "false" {
				t.Fatal("lost switch", key)
			}
		}
		for _, key := range []string{"description", "checklist"} {
			i := slices.IndexFunc(object.Fields, func(field metadata.ManagerFieldView) bool { return field.Key == key })
			if i < 0 {
				t.Fatal("missing field", key)
			}
			var presentation map[string]bool
			if err := json.Unmarshal(property(object.Fields[i].Properties, "presentation"), &presentation); err != nil {
				t.Fatal(err)
			}
			for _, mode := range []string{"create", "compact", "detail"} {
				if enabled, ok := presentation[mode]; !ok || enabled {
					t.Fatal("lost card visibility", key, mode)
				}
			}
		}
		return
	}
	t.Fatal("missing Activity after restart")
}
