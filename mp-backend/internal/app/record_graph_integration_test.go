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
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"testing"
	"time"

	"github.com/coder/websocket/wsjson"
	"github.com/jackc/pgx/v5/pgxpool"

	"mpcrm/internal/config"
	"mpcrm/internal/core/drafts"
	core "mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/internal/postgres"
	"mpcrm/internal/redis"
	"mpcrm/internal/testutil/draftredis"
	testmetadata "mpcrm/internal/testutil/metadata"
)

type recordHTTPFixture struct {
	*testing.T
	addr           string
	client         *http.Client
	csrf, key      string
	idempotencyKey string
}

const graphOrigin = "http://records.example.com"

func (f recordHTTPFixture) call(method, path string, value any, status int, dest any) {
	f.Helper()
	var body []byte
	var err error
	if value != nil {
		body, err = json.Marshal(value)
		if err != nil {
			f.Fatal(err)
		}
	}
	req, err := http.NewRequestWithContext(f.Context(), method, f.addr+path, bytes.NewReader(body))
	if err != nil {
		f.Fatal(err)
	}
	if f.idempotencyKey != "" {
		req.Header.Set("Idempotency-Key", f.idempotencyKey)
	}
	if value != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if f.key == "" {
		req.Header.Set("Origin", graphOrigin)
		if f.csrf != "" {
			req.Header.Set("X-CSRF-Token", f.csrf)
		}
	} else {
		req.Header.Set("Authorization", "Bearer "+f.key)
	}
	resp, err := f.client.Do(req)
	if err != nil {
		f.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != status {
		var msg struct{ Error string }
		_ = json.NewDecoder(resp.Body).Decode(&msg)
		f.Fatalf("%s %s returned %d (%s), want %d", method, path, resp.StatusCode, msg.Error, status)
	}
	if dest != nil {
		if err := json.NewDecoder(resp.Body).Decode(dest); err != nil {
			f.Fatal(err)
		}
	} else if _, err := io.Copy(io.Discard, resp.Body); err != nil {
		f.Fatal(err)
	}
}

func (f recordHTTPFixture) recordsPath(object string) string {
	if f.key != "" {
		return "/api/v1/records/" + object
	}
	return "/api/web/records/" + object
}
func (f recordHTTPFixture) draft(object string) string {
	f.Helper()
	var out struct{ ID string }
	f.call("POST", f.recordsPath(object)+"/drafts", nil, 201, &out)
	if !records.ValidID(out.ID) {
		f.Fatal("invalid draft UUID", out.ID)
	}
	return out.ID
}
func (f recordHTTPFixture) get(object, id string) records.Row {
	f.Helper()
	var row records.Row
	f.call("GET", f.recordsPath(object)+"/"+id, nil, 200, &row)
	if row.ID != id || row.Version < 1 {
		f.Fatal("invalid record identity or version", object, id, row.ID, row.Version)
	}
	return row
}
func assertLinks(t *testing.T, row records.Row, field string, names map[string]string) {
	t.Helper()
	list, ok := row.Values[field].([]any)
	if !ok || len(list) != len(names) {
		t.Fatalf("%s.%s links: %#v", row.ID, field, row.Values[field])
	}
	seen := map[string]bool{}
	for _, v := range list {
		link, ok := v.(map[string]any)
		id, _ := link["id"].(string)
		n, expected := names[id]
		if !ok || len(link) != 3 || link["canOpen"] != true || !expected || link["name"] != n || seen[id] {
			t.Fatalf("invalid paired id and title for %s: %#v", field, v)
		}
		seen[id] = true
	}
}

func grantsForRole(policy records.ObjectACL, role string) []records.RoleGrant {
	var matches []records.RoleGrant
	for _, grant := range policy.Grants {
		if grant.RoleID == role {
			matches = append(matches, grant)
		}
	}
	return matches
}

func (f recordHTTPFixture) grantRole(key string, configure func(*core.RoleTemplate), grants map[string][]string) {
	f.Helper()
	path := "/api/web/admin/acl/roles/" + key
	var view core.RoleInspection
	f.call("GET", path, nil, 200, &view)
	if configure != nil {
		configure(&view.Definition)
	}
	policies := map[string][]records.RoleGrant{}
	for object, actions := range grants {
		for _, action := range actions {
			policies[object] = append(policies[object], records.RoleGrant{RoleID: view.RoleID, Action: action, Scope: "all"})
		}
	}
	f.call("PUT", path, map[string]any{"revision": view.Revision, "definition": view.Definition, "policies": policies}, 204, nil)
}

// A read-only and a write-only key receive the same role. This isolates the
// scope check from the ACL and proves that POST is a read on these routes.
func checkQueryTransports(t *testing.T, web recordHTTPFixture, expected records.Row) {
	t.Helper()
	type body = map[string]any
	const search = "oThEr"
	query := body{"fields": []string{"name"}, "filterText": `name contains "oth"`, "sort": []body{{"field": "name"}}, "includeTotal": true}
	verify := func(client recordHTTPFixture, prefix string, want int) {
		t.Helper()
		client.call("POST", prefix+"/expressions/compile", body{"object": "LineItem", "expression": "{qty}"}, 404, nil)
		var catalog struct{ Functions []struct{ Name string } }
		client.call("GET", prefix+"/expressions/functions", nil, want, &catalog)
		if want == 200 && len(catalog.Functions) == 0 {
			t.Fatal("empty expression catalog")
		}
		var page records.QueryPage
		client.call("POST", prefix+"/records/Tag/query", query, want, &page)
		var hits records.SearchPage
		client.call("POST", prefix+"/search", body{"search": search}, want, &hits)
		if want == 200 {
			if page.Total == nil || *page.Total != 1 || len(page.Items) != 1 || page.Items[0].ID != expected.ID || len(page.Items[0].Values) != 1 || page.Items[0].Values["name"] != "Other" {
				t.Fatalf("%s query %+v", prefix, page)
			}
			if len(hits.Items) != 1 || hits.Items[0].Object != "Tag" || hits.Items[0].Row.ID != expected.ID || len(hits.Items[0].Row.Values) != 1 {
				t.Fatalf("%s search %+v", prefix, hits)
			}
		}
	}
	verify(web, "/api/web", 200)
	for _, tc := range []struct {
		scope  string
		status int
	}{{iam.RecordReadScope, 200}, {iam.RecordWriteScope, 403}} {
		var key struct{ Token, UserID string }
		web.call("POST", "/api/web/admin/api-keys", body{"name": "Query " + tc.scope, "scopes": []string{tc.scope}}, 201, &key)
		role := web.get("Role", core.GeneralRoleID)
		path := fmt.Sprintf("%s/%s/relations/users/User/%s", web.recordsPath("Role"), role.ID, key.UserID)
		var linked records.Row
		web.call("PUT", fmt.Sprintf("%s?version=%d", path, role.Version), nil, 200, &linked)
		client := recordHTTPFixture{T: t, addr: web.addr, client: &http.Client{Timeout: 10 * time.Second}, key: key.Token}
		verify(client, "/api/v1", tc.status)
		checkDiscovery := func(visible bool) {
			t.Helper()
			var spec struct {
				Paths map[string]map[string]json.RawMessage
			}
			client.call("GET", "/api/v1/openapi.json", nil, tc.status, &spec)
			path := spec.Paths["/api/v1/records/Tag"]
			if (path["get"] != nil) != visible || path["post"] != nil {
				t.Fatalf("unexpected Tag operations with %s and visibility %t", tc.scope, visible)
			}
		}
		checkDiscovery(tc.status == 200)
		web.call("DELETE", fmt.Sprintf("%s?version=%d", path, linked.Version), nil, 204, nil)
		checkDiscovery(false)
		client.call("POST", "/api/v1/records/Tag/query", query, 403, nil)
	}
}

func checkQueryDraftSource(t *testing.T, owner, other recordHTTPFixture, expected records.Row) {
	t.Helper()
	type body = map[string]any
	path := owner.recordsPath("Tag")
	var draft records.DraftView
	owner.call("POST", path+"/drafts", nil, 201, &draft)
	draftPath := path + "/drafts/" + draft.ID
	owner.call("PATCH", draftPath, body{"revision": draft.Revision, "values": body{"name": expected.Values["name"]}}, 200, &draft)
	source := body{"object": "Tag", "id": draft.ID, "draftRevision": draft.Revision}
	q := body{"source": source, "filter": body{"field": "name", "op": "eq", "value": body{"source": "name"}}}
	var result records.QueryPage
	owner.call("POST", path+"/query", q, 200, &result)
	if len(result.Items) != 1 || result.Items[0].ID != expected.ID {
		t.Fatalf("draft source returned %+v", result)
	}
	other.call("POST", other.recordsPath("Tag")+"/query", q, 400, nil)
	owner.call("PATCH", draftPath, body{"revision": draft.Revision, "values": body{"name": "Changed"}}, 200, &draft)
	owner.call("POST", path+"/query", q, 409, nil)
	owner.call("DELETE", fmt.Sprintf("%s?revision=%d", draftPath, draft.Revision), nil, 204, nil)
	q["source"] = body{"object": "Tag", "id": expected.ID}
	var saved records.QueryPage
	owner.call("POST", path+"/query", q, 200, &saved)
	if len(saved.Items) != 1 || saved.Items[0].ID != expected.ID {
		t.Fatalf("stored source returned %+v", saved)
	}
}

// Request two pages with the same browser draft or saved integration source. Neither expression is
// part of the projection. Editing a condition invalidates its continuation.
func checkNumericQuery(t *testing.T, client recordHTTPFixture) {
	t.Helper()
	type body = map[string]any
	path := client.recordsPath("LineItem")
	var source body
	if client.key != "" {
		var page records.QueryPage
		client.call("POST", path+"/query", body{"search": "Gamma"}, 200, &page)
		if len(page.Items) != 1 {
			t.Fatal(page)
		}
		source = body{"object": "LineItem", "id": page.Items[0].ID}
	} else {
		var initial records.DraftView
		client.call("POST", path+"/drafts", nil, 201, &initial)
		if len(initial.Preview) != 1 || initial.Preview[0].Values["qty"] != float64(1) || len(initial.Values) != 0 {
			t.Fatalf("%s initial defaults: %+v", path, initial)
		}
		draftPath := path + "/drafts/" + initial.ID
		var draft records.DraftView
		client.call("PATCH", draftPath, body{"revision": initial.Revision, "values": body{"limit": 8, "name": "Preview", "qty": 2, "price": "5.25"}}, 200, &draft)
		var restored records.DraftView
		client.call("GET", draftPath, nil, 200, &restored)
		wantPreview := []records.DraftResult{{Object: "LineItem", ID: draft.ID, Values: body{"total": "10.5", "display": "Line Preview"}}}
		if !reflect.DeepEqual(draft.Preview, wantPreview) || !reflect.DeepEqual(restored.Preview, wantPreview) || len(restored.Values) != 4 {
			t.Fatalf("%s draft preview: %+v restored: %+v", path, draft, restored)
		}
		if v := draft.RuleStates["choice"].Visible; v == nil || *v {
			t.Fatalf("expected hidden choice on draft: %+v", draft.RuleStates)
		}
		source = body{"object": "LineItem", "id": draft.ID, "draftRevision": draft.Revision}
		defer client.call("DELETE", fmt.Sprintf("%s?revision=%d", draftPath, draft.Revision), nil, 204, nil)
	}
	var choices records.QueryPage
	client.call("POST", client.recordsPath("Tag")+"/query", body{"candidateField": "choice", "source": source, "search": "Other"}, 200, &choices)
	if len(choices.Items) != 1 || len(choices.Items[0].Values) != 1 || choices.Items[0].Values["name"] != "Other" {
		t.Fatalf("picker: %+v", choices)
	}
	q := body{
		"fields":       []string{"name"},
		"source":       source,
		"limit":        1,
		"includeTotal": true,
		"sort":         []body{{"field": "name"}},
		"filter":       body{"expr": "qty * price", "op": "gt", "value": body{"expr": "$source.limit - used"}},
	}
	var first, second records.QueryPage
	client.call("POST", path+"/query", q, 200, &first)
	if len(first.Items) != 1 || len(first.Items[0].Values) != 1 || first.Items[0].Values["name"] != "Alpha" || first.Total == nil || *first.Total != 2 || first.NextCursor == "" {
		t.Fatalf("first arithmetic page %+v", first)
	}
	line := client.get("LineItem", first.Items[0].ID)
	if v := line.RuleStates["choice"].Visible; v == nil || !*v {
		t.Fatalf("expected visible choice on record: %+v", line.RuleStates)
	}
	if line.Values["total"] != "10.5" || line.Values["display"] != "Line Alpha" {
		t.Fatalf("computed values for %s: %#v", path, line.Values)
	}
	q["cursor"] = first.NextCursor
	delete(q, "includeTotal")
	client.call("POST", path+"/query", q, 200, &second)
	if len(second.Items) != 1 || second.Items[0].Values["name"] != "Beta" || second.Total != nil || second.NextCursor != "" {
		t.Fatalf("second arithmetic page %+v", second)
	}
	invalid := func(request body) {
		t.Helper()
		if client.key == "" {
			var failure struct{ Error string }
			client.call("POST", path+"/query", request, 400, &failure)
			if failure.Error != "invalid_record" {
				t.Fatalf("web arithmetic error %+v", failure)
			}
		} else {
			var failure struct{ Error struct{ Code string } }
			client.call("POST", path+"/query", request, 400, &failure)
			if failure.Error.Code != "INVALID_RECORD" {
				t.Fatalf("v1 arithmetic error %+v", failure)
			}
		}
	}
	q["filter"] = body{"field": "used", "op": "gt", "value": body{"expr": "$source.limit - qty * price"}}
	invalid(q)
	delete(q, "cursor")
	q["countOnly"] = true
	var count records.QueryPage
	client.call("POST", path+"/query", q, 200, &count)
	if count.Total == nil || *count.Total != 2 || len(count.Items) != 0 {
		t.Fatal(count)
	}
	var precise records.QueryPage
	client.call("POST", path+"/query", body{"filter": body{"expr": "qty * price", "op": "eq", "value": "10.50"}}, 200, &precise)
	if len(precise.Items) != 1 || precise.Items[0].ID != first.Items[0].ID {
		t.Fatal(precise)
	}
	var divided records.QueryPage
	client.call("POST", path+"/query", body{"filter": body{"expr": "price / qty", "op": "eq", "value": "2.625"}}, 200, &divided)
	if len(divided.Items) != 1 || divided.Items[0].ID != first.Items[0].ID {
		t.Fatal(divided)
	}
	var called records.QueryPage
	client.call("POST", path+"/query", body{
		"source":    source,
		"filter":    body{"expr": "ROUND([qty] * [price], 2)", "op": "gt", "value": body{"expr": "ABS([$source.limit] - [used])"}},
		"countOnly": true,
	}, 200, &called)
	if called.Total == nil || *called.Total != 2 {
		t.Fatal(called)
	}
	var braced records.QueryPage
	client.call("POST", path+"/query", body{
		"source":    source,
		"filter":    body{"expr": "ROUND({qty} * {price}, 2)", "op": "gt", "value": body{"expr": "ABS({$source.limit} - {used})"}},
		"countOnly": true,
	}, 200, &braced)
	if !reflect.DeepEqual(braced, called) {
		t.Fatalf("braced field paths changed the selection: %+v", braced)
	}
	for _, condition := range []body{
		{"expr": "ROUND(price, 25)", "op": "gt", "value": 0},
		{"expr": "ABS(name)", "op": "gt", "value": 0},
		{"expr": "UNKNOWN(price)", "op": "gt", "value": 0},
		{"expr": "qty / name", "op": "gt", "value": 0},
		{"expr": "qty + name", "op": "eq", "value": 0},
		{"expr": "qty + 2", "op": "contains", "value": 1},
		{"expr": "qty * price", "field": "qty", "op": "gt", "value": 0},
		{"field": "qty", "op": "eq", "value": body{"expr": "$source.limit - used"}},
	} {
		invalid(body{"filter": condition})
	}
}

type recordTestServer struct {
	credentials      map[string]string
	ctx              context.Context
	pool             *pgxpool.Pool
	db               *postgres.Service
	directory, state string
	store            *publication.Service
	serve            func(*testing.T, *publication.Service) string
	web              recordHTTPFixture
	login            func(*testing.T) recordHTTPFixture
}

// Bound each database operation independently. A late assertion or a simulated
// restart must not inherit time spent in unrelated HTTP and WebSocket scenarios.
func recordDBContext(t *testing.T) context.Context {
	ctx, cancel := context.WithTimeout(t.Context(), 70*time.Second)
	t.Cleanup(cancel)
	return ctx
}

// Each scenario owns its catalog, database, draft namespace and administrator.
// Additional sessions use the same account with separate cookies and CSRF tokens.
func newRecordTestServer(t *testing.T) recordTestServer {
	t.Helper()
	pool := testmetadata.Database(t)
	ctx := recordDBContext(t)
	conn := pool.Config().ConnConfig
	db, err := postgres.Open(ctx, config.PostgresConfig{User: conn.User, Password: conn.Password, Host: conn.Host, Port: int(conn.Port), Database: conn.Database})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	directory, state := t.TempDir(), filepath.Join(t.TempDir(), "state")
	store := databaseCatalogService(directory, state, db)
	if err = store.Publish(ctx); err != nil {
		t.Fatal(err)
	}
	repo := db.SessionRepository()
	if err = repo.Prepare(ctx, true); err != nil {
		t.Fatal(err)
	}
	if _, err := db.OpenJobs(ctx); err != nil {
		t.Fatal(err)
	}
	sessions := iam.NewSessionManager(repo, nil, time.Hour, false)
	accounts := db.Accounts()
	client, namespace := draftredis.Client(t)
	serve := func(t *testing.T, store *publication.Service) string {
		t.Helper()
		recordsRepo := db.Records(store.Snapshot).WithRolePublication(store.PublishPendingRoles)
		draftService := drafts.NewService(redis.NewDraftStore(client, namespace), recordsRepo)
		server, err := openHTTP(config.Config{HTTPAddress: "127.0.0.1:0", HTTPTrustedOrigin: graphOrigin}, sessions, webProviders(accounts, sessions, store, recordsRepo), recordAPI{drafts: draftService, repository: recordsRepo, keys: accounts, snapshot: store.Snapshot})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = server.Shutdown(context.Background()) })
		return "http://" + server.Addr().String()
	}
	addr := serve(t, store)
	credentials := map[string]string{"login": "graph-admin@example.com", "password": rand.Text()}
	login := func(t *testing.T, register bool) recordHTTPFixture {
		t.Helper()
		jar, err := cookiejar.New(nil)
		if err != nil {
			t.Fatal(err)
		}
		web := recordHTTPFixture{T: t, addr: addr, client: &http.Client{Jar: jar, Timeout: 10 * time.Second}}
		if register {
			web.call("POST", "/api/web/iam/register", credentials, 201, nil)
		}
		var token struct{ CSRFToken string }
		web.call("POST", "/api/web/iam/login/challenge", nil, 200, &token)
		web.csrf = token.CSRFToken
		web.call("POST", "/api/web/iam/login", credentials, 200, &token)
		web.csrf = token.CSRFToken
		return web
	}
	return recordTestServer{
		credentials: credentials,
		ctx:         ctx, pool: pool, db: db, directory: directory, state: state,
		store: store, serve: serve, web: login(t, true),
		login: func(t *testing.T) recordHTTPFixture { return login(t, false) },
	}
}

func (web recordHTTPFixture) issueRecordKey() (recordHTTPFixture, iam.RecordKeyGrant) {
	web.Helper()
	var key iam.RecordKeyGrant
	web.call("POST", "/api/web/admin/api-keys", map[string]any{"name": "Graph integration", "scopes": []string{"records:read", "records:write"}}, 201, &key)
	if key.Token == "" {
		web.Fatal("missing integration credential")
	}
	public := recordHTTPFixture{T: web.T, addr: web.addr, client: &http.Client{Timeout: 10 * time.Second}, key: key.Token}
	return public, key
}

func graphOperatorRole(userID string) map[string]any {
	type objectMap = map[string]any
	return objectMap{"values": objectMap{"name": "Graph operator", "key": "graphOperator", "users": []objectMap{{"id": userID}}}}
}

func (web recordHTTPFixture) grantGraphModules() {
	web.Helper()
	web.grantRole("graphOperator", func(def *core.RoleTemplate) {
		def.Admin["crm"]["read"] = true
		def.Admin["tasks"]["read"] = true
	}, map[string][]string{"Task": {"read"}})
}

func TestRecordGraphThroughBrowserAndPublicAPI(t *testing.T) {
	server := newRecordTestServer(t)
	db, web := server.db, server.web
	directory, state := server.directory, server.state
	readSource := func(name string) ([]byte, error) {
		_, docs, err := db.CatalogSourceFiles(recordDBContext(t))
		if err == nil && docs[name] == nil {
			return nil, os.ErrNotExist
		}
		return docs[name], err
	}
	var catalog struct{ Revision string }
	const manager = "/api/web/admin/metadata"
	web.call("GET", manager, nil, 200, &catalog)
	type objectMap = map[string]any
	var preview struct {
		Revision, Candidate string
		Objects             []struct{ Key string }
	}
	web.call("POST", manager+"/preview", objectMap{"revision": catalog.Revision, "objects": objectMap{"QuotePreview": objectMap{"fields": objectMap{"budget": objectMap{"type": "decimal"}}}}}, 200, &preview)
	if len(preview.Objects) != 1 || preview.Objects[0].Key != "QuotePreview" || preview.Revision != catalog.Revision || preview.Candidate == catalog.Revision {
		t.Fatal(preview)
	}
	web.call("GET", web.recordsPath("QuotePreview")+"/schema", nil, 404, nil)
	web.call("POST", manager, objectMap{"revision": catalog.Revision, "objects": map[string]json.RawMessage{
		"LineItem":  json.RawMessage(`{"relations":{"parent":{"targets":["Tag","Team"]},"choice":{"targets":["Tag"]}},"fields":{"parent":{"type":"parent"},"choice":{"type":"relation","settings":{"rules":{"visible":[{"field":"limit","op":"eq","value":8}]}}},"qty":{"type":"integer","settings":{"defaultValue":1}},"price":{"type":"decimal"},"used":{"type":"integer"},"limit":{"type":"integer"},"total":{"type":"expression","settings":{"materialized":true,"expressionTemplate":{"source":"{qty} * {price}"}}},"display":{"type":"expression","settings":{"expressionTemplate":{"source":"Line {name}"}}}}}`),
		"BatchItem": batchItemDefinition(t, 0, "memo"),
		"BatchLink": json.RawMessage(`{"settings":{"indexes":{"groups":[{"fields":["item","name"],"unique":true}]}},"fields":{"item":{"type":"relation"}},"relations":{"item":{"targets":["BatchItem"]}}}`),
		"Team":      json.RawMessage(`{"fields":{"tickets":{"type":"relation_many"}},"relations":{"tickets":{"targets":["Ticket"],"inverseOf":"team"}}}`),
		"Ticket":    json.RawMessage(`{"fields":{"budget":{"type":"currency","settings":{"defaultCurrency":"USD"}},"team":{"type":"relation"},"markers":{"type":"relation_many"}},"relations":{"team":{"targets":["Team"]},"markers":{"targets":["Tag"]}}}`),
		"Tag":       json.RawMessage(`{"settings":{"indexes":{"fields":[{"field":"code","unique":true,"dedup":true}]}},"fields":{"code":{"type":"short_text"},"tickets":{"type":"relation_many"}},"relations":{"tickets":{"targets":["Ticket"],"inverseOf":"markers"}}}`),
	}}, 200, nil)
	groupID, revision := checkIndexManager(t, web, "memo")
	// The server owns the ID. An edit changes the group's members while
	// preserving the ID read from the manager.
	editGroup := func(id int64, status int) {
		t.Helper()
		web.call("POST", manager, objectMap{"revision": revision, "objects": map[string]json.RawMessage{
			"BatchItem": batchItemDefinition(t, id, "position"),
		}}, status, nil)
	}
	editGroup(groupID%core.MaxIndexGroupID+1, 400)
	editGroup(groupID, 200)
	if id, _ := checkIndexManager(t, web, "position"); id != groupID {
		t.Fatal("index group identity changed during editing", groupID, id)
	}
	for _, object := range []string{"Team", "Ticket", "Tag"} {
		raw, err := readSource(core.ObjectACLPath(object))
		if err != nil {
			t.Fatalf("created %s without an ACL: %v", object, err)
		}
		testmetadata.AssertObjectACL(t, raw, 1, testmetadata.InitialGeneralGrants(), nil)
	}
	public, key := web.issueRecordKey()
	public.call("GET", "/api/v1/admin/metadata", nil, 404, nil)
	public.call("GET", "/api/v1/admin/acl/Ticket", nil, 404, nil)
	public.call("PUT", "/api/v1/admin/acl/Ticket", objectMap{"grants": []objectMap{}}, 404, nil)
	var acl core.ACLView
	web.call("GET", "/api/web/admin/acl/Ticket", nil, 200, &acl)
	if len(acl.AvailableScopes) != 2 || acl.AvailableScopes[0] != "all" || acl.AvailableScopes[1] != "own" || len(grantsForRole(acl.ObjectACL, core.GeneralRoleID)) != len(acl.Grants) {
		t.Fatal("unexpected initial scope options", acl)
	}
	web.call("PUT", "/api/web/admin/acl/Ticket", objectMap{"revision": acl.Revision, "grants": []objectMap{{"roleId": records.NewID(), "action": "read", "scope": "group"}}}, 400, nil)
	public.call("GET", public.recordsPath("Ticket"), nil, 403, nil)
	public.call("GET", public.recordsPath("Ticket")+"/schema", nil, 403, nil)
	for _, suffix := range []string{"/duplicates", "/upsert"} {
		public.call("POST", public.recordsPath("BatchItem")+suffix, objectMap{"values": objectMap{"phone": "+12025550129"}}, 403, nil)
	}
	// General is never implicit for an API subject. Its default delete scope
	// follows the creator and is narrower than its object-wide read grant.
	general := web.get("Role", core.GeneralRoleID)
	var assigned records.Row
	web.call("PUT", fmt.Sprintf("%s/%s/relations/users/User/%s?version=%d", web.recordsPath("Role"), general.ID, key.UserID, general.Version), nil, 200, &assigned)
	t.Run("currency defaults only guide manual entry", func(t *testing.T) {
		web, public := web, public
		web.T, public.T = t, t
		var schema struct {
			Fields map[string]records.FieldDescription
		}
		web.call("GET", web.recordsPath("Ticket")+"/schema", nil, 200, &schema)
		if got := string(schema.Fields["budget"].Settings["defaultCurrency"]); got != `"USD"` {
			t.Fatalf("missing field default in browser schema: %q", got)
		}
		var publicSchema struct {
			Fields map[string]records.FieldDescription
		}
		public.call("GET", public.recordsPath("Ticket")+"/schema", nil, 200, &publicSchema)
		if publicSchema.Fields["budget"].Settings["defaultCurrency"] != nil {
			t.Fatal("integration schema included a browser-only hint")
		}
		var ticket records.Row
		path := public.recordsPath("Ticket")
		public.call("POST", path, objectMap{"values": objectMap{"name": "Travel", "budgetValue": "4.25", "budgetCurrency": "EUR"}}, 201, &ticket)
		web.call("PUT", "/api/web/admin/workspace", objectMap{"formatVersion": 1, "revision": 0, "values": objectMap{
			"availableCurrencies": []string{"USD", "RUB"}, "defaultCurrency": "RUB",
		}}, 200, nil)
		web.call("PATCH", web.recordsPath("Ticket")+"/"+ticket.ID, objectMap{"version": ticket.Version, "values": objectMap{"name": "Trip"}}, 200, nil)
		ticket = public.get("Ticket", ticket.ID)
		if ticket.Values["budgetCurrency"] != "EUR" || ticket.Values["budgetValue"] != "4.25" {
			t.Fatalf("changed stored currency and amount: %v", ticket.Values)
		}
		update := func(code string, status int) {
			public.call("PATCH", path+"/"+ticket.ID, objectMap{"version": ticket.Version,
				"values": objectMap{"budgetCurrency": code, "budgetValue": "5.75"}}, status, nil)
		}
		update("bad", 400)
		update("KZT", 200)
		if row := web.get("Ticket", ticket.ID); row.Values["budgetCurrency"] != "KZT" || row.Values["budgetValue"] != "5.75" {
			t.Fatalf("API write outside the manual selection: %v", row.Values)
		}
	})
	checkWorkflowTransports(t, web, public, key.ID)
	checkQuoteExample(t, web, public)
	t.Run("live task workspace", func(t *testing.T) { testLiveTaskWorkspace(t, web, public) })
	t.Run("integration owned private list", func(t *testing.T) {
		web, public := web, public
		web.T, public.T = t, t
		var admin struct{ SubjectID string }
		web.call("GET", "/api/web/iam/session", nil, 200, &admin)
		var list, task records.Row
		public.call("POST", public.recordsPath("TaskList"), objectMap{"values": objectMap{"name": "Private", "private": true}}, 201, &list)
		public.call("POST", public.recordsPath("Task"), objectMap{"values": objectMap{"name": "Review", "listId": list.ID}}, 201, &task)
		membership := func(client recordHTTPFixture) string {
			return fmt.Sprintf("%s/%s/relations/members/User/%s?version=%d", client.recordsPath("TaskList"), list.ID, admin.SubjectID, list.Version)
		}
		check := func(status int) {
			t.Helper()
			web.call("GET", web.recordsPath("TaskList")+"/"+list.ID, nil, status, nil)
			web.call("GET", web.recordsPath("Task")+"/"+task.ID, nil, status, nil)
			web.call("GET", web.recordsPath("Task")+"/"+task.ID+"/comments", nil, status, nil)
			web.call("POST", "/api/web/tasks/query", objectMap{"scope": "list", "id": list.ID}, status, nil)
		}
		check(404)
		web.call("PUT", membership(web), nil, 404, nil)
		public.call("PUT", membership(public), nil, 200, &list)
		check(200)
		public.call("DELETE", membership(public), nil, 204, nil)
		check(404)
		list = public.get("TaskList", list.ID)
		public.call("DELETE", fmt.Sprintf("%s/%s?version=%d", public.recordsPath("Task"), task.ID, task.Version), nil, 204, nil)
		public.call("DELETE", fmt.Sprintf("%s/%s?version=%d", public.recordsPath("TaskList"), list.ID, list.Version), nil, 204, nil)
	})
	t.Run("shared list access without editor", func(t *testing.T) {
		web, public := web, public
		web.T, public.T = t, t
		var list, task records.Row
		web.call("POST", web.recordsPath("TaskList"), objectMap{"values": objectMap{"name": "Team", "private": false}}, 201, &list)
		web.call("POST", web.recordsPath("Task"), objectMap{"values": objectMap{"name": "Review", "listId": list.ID, "assigneeId": list.Values["createdById"]}}, 201, &task)
		path := web.recordsPath("TaskList") + "/" + list.ID
		members := []objectMap{{"id": key.UserID}}
		web.call("PATCH", path, objectMap{"version": list.Version + 1, "values": objectMap{"members": members}}, 409, nil)
		web.call("PATCH", path, objectMap{"version": list.Version, "values": objectMap{"members": members, "name": "Other"}}, 404, nil)
		var review struct{ Issues []records.FieldError }
		patch := objectMap{"version": list.Version, "values": objectMap{"members": members}}
		web.call("PATCH", path, patch, 400, &review)
		if len(review.Issues) != 1 || review.Issues[0].Code != "task_list_assignments" || review.Issues[0].Params["count"] != float64(1) {
			t.Fatal("missing assignment review", review)
		}
		if current := web.get("Task", task.ID); current.Version != task.Version || current.Values["assigneeId"] != list.Values["createdById"] {
			t.Fatal("review altered the task", current)
		}
		patch["assignmentResolution"] = objectMap{"revision": review.Issues[0].Params["revision"], "assigneeId": nil}
		var saved records.Row
		web.call("PATCH", path, patch, 200, &saved)
		if saved.ID != list.ID || saved.Version != list.Version+1 || saved.Values == nil || len(saved.Values) != 0 {
			t.Fatal("unexpected projection after revocation", saved)
		}
		web.call("GET", path, nil, 404, nil)
		web.call("GET", web.recordsPath("Task")+"/"+task.ID, nil, 404, nil)
		web.call("PATCH", path, objectMap{"version": list.Version, "values": objectMap{"members": []any{}}}, 404, nil)
		if current := public.get("Task", task.ID); current.Version != task.Version+1 || current.Values["assigneeId"] != nil {
			t.Fatal("atomic list and assignment update", current)
		} else {
			task = current
		}
		restricted := public.get("TaskList", list.ID)
		if restricted.Values["name"] != "Team" || restricted.Values["createdById"] != list.Values["createdById"] || restricted.Values["private"] != false {
			t.Fatal("selection changed the owner or category", restricted.Values)
		}
		public.call("PATCH", public.recordsPath("TaskList")+"/"+list.ID, objectMap{"version": restricted.Version, "values": objectMap{"members": []any{}}}, 200, &saved)
		web.call("GET", path, nil, 200, nil)
		web.call("DELETE", fmt.Sprintf("%s/%s?version=%d", web.recordsPath("Task"), task.ID, task.Version), nil, 204, nil)
		web.call("DELETE", fmt.Sprintf("%s?version=%d", path, saved.Version), nil, 204, nil)
	})
	t.Run("private task comments", func(t *testing.T) {
		web, public := web, public
		web.T, public.T = t, t
		var list, task records.Row
		web.call("POST", web.recordsPath("TaskList"), objectMap{"values": objectMap{"name": "Private", "private": true}}, 201, &list)
		web.call("POST", web.recordsPath("Task"), objectMap{"values": objectMap{"name": "Review", "listId": list.ID}}, 201, &task)
		suffix := "/" + task.ID + "/comments"
		apiPath, webPath := public.recordsPath("Task")+suffix, web.recordsPath("Task")+suffix
		input := records.CommentInput{ID: records.NewID(), Text: "Ready for review"}
		public.call("GET", apiPath, nil, 404, nil)
		public.call("POST", apiPath, input, 404, nil)
		membership := fmt.Sprintf("%s/%s/relations/members/User/%s?version=%d", web.recordsPath("TaskList"), list.ID, key.UserID, list.Version)
		web.call("PUT", membership, nil, 200, &list)

		var created, replay records.Comment
		public.call("POST", apiPath, input, 201, &created)
		public.call("POST", apiPath, input, 201, &replay)
		if created.ID != input.ID || created.Text != input.Text || created.AuthorID != key.UserID || created.CreatedAt.IsZero() || !reflect.DeepEqual(created, replay) {
			t.Fatal("unexpected API comment or replay", created, replay)
		}
		public.call("POST", apiPath, records.CommentInput{ID: input.ID, Text: "Changed"}, 409, nil)
		web.call("POST", webPath, input, 409, nil)

		var thread records.CollaborationPage[records.Comment]
		web.call("GET", webPath, nil, 200, &thread)
		if !reflect.DeepEqual(thread.Items, []records.Comment{created}) {
			t.Fatal("browser did not see exactly one original API comment", thread)
		}
		reply := records.CommentInput{ID: records.NewID(), ReplyTo: created.ID, Text: "Reviewed"}
		var posted records.Comment
		web.call("POST", webPath, reply, 201, &posted)
		var page records.CollaborationPage[records.Comment]
		public.call("GET", apiPath+"?limit=1", nil, 200, &page)
		if !posted.CanEdit || !posted.CanDelete || posted.Version != 1 {
			t.Fatal("browser author cannot manage own reply", posted)
		}
		// The API user may reply but cannot manage another author's comment.
		posted.CanEdit, posted.CanDelete = false, false
		if posted.ID != reply.ID || posted.ReplyTo != created.ID || posted.AuthorID == "" || posted.AuthorID == key.UserID ||
			page.NextCursor == "" || !reflect.DeepEqual(page.Items, []records.Comment{posted}) {
			t.Fatal("API did not see the browser reply", posted, page)
		}
		var older records.CollaborationPage[records.Comment]
		public.call("GET", apiPath+"?before="+url.QueryEscape(page.NextCursor), nil, 200, &older)
		if older.NextCursor != "" || !reflect.DeepEqual(older.Items, thread.Items) {
			t.Fatal("unexpected second page", older)
		}
		ctx, cancel := context.WithTimeout(t.Context(), 12*time.Second)
		defer cancel()
		conn := dialRecordSocket(ctx, t, web)
		defer conn.CloseNow()
		if err := wsjson.Write(ctx, conn, objectMap{"csrfToken": web.csrf, "object": "Task", "id": task.ID, "query": objectMap{"fields": []string{"name"}}}); err != nil {
			t.Fatal(err)
		}
		expectDiscussion := func(kind string) {
			t.Helper()
			var event socketEvent
			if err := wsjson.Read(ctx, conn, &event); err != nil || event.Type != kind || !event.Comments || kind == "update" && event.Page != nil {
				t.Fatal("expected discussion refresh", event, err)
			}
		}
		expectDiscussion("ready")
		change := objectMap{"version": 1, "text": "Corrected"}
		public.call("PATCH", apiPath+"/"+posted.ID, change, 403, nil)
		public.call("DELETE", apiPath+"/"+posted.ID+"?version=1", nil, 403, nil)
		public.call("PATCH", apiPath+"/"+created.ID, objectMap{"version": 1, "text": "X", "replyTo": posted.ID}, 400, nil)
		public.call("PATCH", apiPath+"/"+created.ID, change, 204, nil)
		expectDiscussion("update")
		web.call("PATCH", webPath+"/"+created.ID, change, 409, nil)
		web.call("GET", webPath, nil, 200, &thread)
		if len(thread.Items) != 2 || thread.Items[1].Text != "Corrected" || thread.Items[1].Version != 2 {
			t.Fatal("browser missed API edit", thread)
		}
		web.call("PATCH", webPath+"/"+created.ID, objectMap{"version": 2, "text": "Moderated"}, 204, nil)
		expectDiscussion("update")
		public.call("DELETE", apiPath+"/"+created.ID, nil, 400, nil)
		public.call("DELETE", apiPath+"/"+created.ID+"?version=3", nil, 204, nil)
		expectDiscussion("update")
		web.call("GET", webPath, nil, 200, &thread)
		if len(thread.Items) != 2 || !thread.Items[1].Deleted || thread.Items[1].Text != "" || thread.Items[0].ReplyTo != created.ID {
			t.Fatal("browser lost reply or exposed deleted content", thread)
		}
		web.call("DELETE", webPath+"/"+posted.ID+"?version=1", nil, 204, nil)
		expectDiscussion("update")
		public.call("GET", apiPath, nil, 200, &page)
		if len(page.Items) != 0 {
			t.Fatal("API still sees a deleted branch", page)
		}
		// Comments leave the task version untouched. Retiring this fixture
		// also keeps the later workspace query isolated.
		web.call("DELETE", fmt.Sprintf("%s/%s?version=%d", web.recordsPath("Task"), task.ID, task.Version), nil, 204, nil)
		public.call("GET", apiPath, nil, 404, nil)
		web.call("DELETE", fmt.Sprintf("%s/%s?version=%d", web.recordsPath("TaskList"), list.ID, list.Version), nil, 204, nil)
	})
	t.Run("conditional schema", func(t *testing.T) {
		var tag string
		for _, status := range []int{200, 304} {
			req, err := http.NewRequestWithContext(t.Context(), "GET", web.addr+web.recordsPath("LineItem")+"/schema?fields=name", nil)
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("Origin", graphOrigin)
			if tag != "" {
				req.Header.Set("If-None-Match", tag)
			}
			resp, err := web.client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			b, err := io.ReadAll(resp.Body)
			resp.Body.Close()
			if err != nil || resp.StatusCode != status || resp.Header.Get("ETag") == "" || resp.Header.Get("Access-Control-Expose-Headers") != "ETag" {
				t.Fatal("conditional schema", resp.StatusCode, resp.Header.Get("Access-Control-Expose-Headers"), err)
			}
			if status == 304 && (resp.Header.Get("ETag") != tag || len(b) != 0) {
				t.Fatal("cached schema response changed")
			}
			tag = resp.Header.Get("ETag")
		}
	})
	for _, client := range []recordHTTPFixture{public, web} {
		var info struct {
			Revision, TitleField string
			Indexes              json.RawMessage
			Fields               map[string]struct {
				Type       string
				Program    any
				Attributes []struct {
					Key, Kind, Role          string
					Operators, FilterTargets []string
				}
				Targets []string
			}
		}
		client.call("GET", client.recordsPath("LineItem")+"/schema", nil, 200, &info)
		if info.Indexes != nil {
			t.Fatal("expected indexes to be omitted for an unindexed object", string(info.Indexes))
		}
		hasType := false
		for _, a := range info.Fields["parent"].Attributes {
			if a.Role == "type" {
				hasType = a.Key == "parentParentType" && slices.Contains(a.Operators, "oneOf") && slices.Contains(a.FilterTargets, "Tag")
			}
		}
		if !hasType {
			t.Fatalf("missing polymorphic type choices: %#v", info.Fields["parent"])
		}
		price := info.Fields["price"]
		if info.TitleField != "name" || info.Revision == "" || price.Type != "decimal" || len(price.Attributes) != 1 || price.Attributes[0].Kind != "decimal" || !slices.Contains(price.Attributes[0].Operators, "gt") || info.Fields["total"].Program == nil {
			t.Fatalf("schema %#v", info)
		}
	}
	var ownTag, otherTag records.Row
	public.call("POST", public.recordsPath("Tag"), objectMap{"values": objectMap{"name": "Owned"}}, 201, &ownTag)
	web.call("POST", web.recordsPath("Tag"), objectMap{"values": objectMap{"name": "Other"}}, 201, &otherTag)
	public.get("Tag", otherTag.ID)
	for _, line := range []objectMap{
		{"name": "Alpha", "parentId": otherTag.ID, "parentParentType": "Tag", "qty": 2, "price": "5.25", "used": 1},
		{"name": "Beta", "qty": 4, "price": "7.00", "used": 3},
		{"name": "Gamma", "limit": 8, "qty": 1, "price": "1.00", "used": 0},
	} {
		web.call("POST", web.recordsPath("LineItem"), objectMap{"values": line}, 201, nil)
	}
	for _, client := range []recordHTTPFixture{public, web} {
		for _, filter := range []objectMap{
			{"field": "parent:Tag", "op": "has", "value": otherTag.ID},
			{"field": "parentType", "op": "eq", "value": "Tag"},
			{"field": "parentParentType", "op": "oneOf", "value": []string{"Tag", "Team"}},
		} {
			var result records.QueryPage
			client.call("POST", client.recordsPath("LineItem")+"/query", objectMap{"filter": filter}, 200, &result)
			if len(result.Items) != 1 || result.Items[0].Values["name"] != "Alpha" {
				t.Fatal(filter, result)
			}
		}
	}
	// Linking Alpha changed the inverse collection on the tag.
	otherTag = web.get("Tag", otherTag.ID)
	if otherTag.Version != 2 {
		t.Fatal("missing inverse link revision", otherTag.Version)
	}
	checkRelatedDisplay(t, web, otherTag)
	checkRelatedDisplay(t, public, otherTag)
	checkNumericQuery(t, web)
	checkNumericQuery(t, public)
	t.Run("list continuation", func(t *testing.T) { testListContinuation(t, web, public) })
	checkRecordActions(t, web, groupID)
	checkRecordActions(t, public, groupID)
	checkMatchingCommands(t, web, public, groupID)
	t.Run("phone validation in drafts and saved records", func(t *testing.T) { checkPhoneValidation(t, web, public) })
	checkQueryDraftSource(t, web, public, otherTag)
	testLiveRelationTable(t, web, otherTag, ownTag)
	ownTag = web.get("Tag", ownTag.ID)
	public.call("POST", public.recordsPath("Tag")+"/drafts", nil, 404, nil)
	public.call("DELETE", fmt.Sprintf("%s/%s?version=%d", public.recordsPath("Tag"), otherTag.ID, otherTag.Version), nil, 404, nil)
	public.call("DELETE", fmt.Sprintf("%s/%s?version=%d", public.recordsPath("Tag"), ownTag.ID, ownTag.Version), nil, 204, nil)
	web.call("DELETE", fmt.Sprintf("%s/%s/relations/users/User/%s?version=%d", web.recordsPath("Role"), general.ID, key.UserID, assigned.Version), nil, 204, nil)
	public.call("GET", public.recordsPath("Tag"), nil, 403, nil)
	checkQueryTransports(t, web, otherTag)
	var role records.Row
	web.call("POST", web.recordsPath("Role"), objectMap{"values": objectMap{"name": "Missing key"}}, 400, nil)
	createRole := graphOperatorRole(key.UserID)
	web.idempotencyKey = "create-graph-operator"
	// Block metadata acceptance after the role transaction commits. A retry
	// must retain both the role UUID and the original command receipt.
	blockPublication := func() func() {
		t.Helper()
		if _, err := server.pool.Exec(recordDBContext(t), `CREATE FUNCTION mpcrm_metadata.pause_role() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'interrupted role publication'; END $$;
    CREATE TRIGGER pause_role BEFORE INSERT OR UPDATE ON mpcrm_metadata.catalog_revision
    FOR EACH ROW EXECUTE FUNCTION mpcrm_metadata.pause_role()`); err != nil {
			t.Fatal(err)
		}
		return func() {
			if _, err := server.pool.Exec(recordDBContext(t), "DROP TRIGGER pause_role ON mpcrm_metadata.catalog_revision; DROP FUNCTION mpcrm_metadata.pause_role()"); err != nil {
				t.Fatal(err)
			}
		}
	}
	resume := blockPublication()
	web.call("POST", web.recordsPath("Role"), createRole, 503, nil)
	pending, err := db.PendingRoleKeys(recordDBContext(t))
	if err != nil || len(pending) != 1 || pending["graphOperator"] == "" {
		t.Fatalf("missing committed role publication: %v %v", pending, err)
	}
	public.call("GET", public.recordsPath("Ticket"), nil, 403, nil)
	resume()
	web.call("POST", web.recordsPath("Role"), createRole, 201, &role)
	if role.ID != pending["graphOperator"] {
		t.Fatalf("retry changed pending role identity: %s", role.ID)
	}
	if pending, err = db.PendingRoleKeys(recordDBContext(t)); err != nil || len(pending) != 0 {
		t.Fatalf("unconsumed role marker: %v %v", pending, err)
	}

	var replayedRole records.Row
	web.call("POST", web.recordsPath("Role"), createRole, 201, &replayedRole)
	web.idempotencyKey = ""
	if role.ID != replayedRole.ID {
		t.Fatal("role initialization did not retain its command receipt")
	}
	for _, object := range []string{"Team", "Ticket", "Tag"} {
		raw, err := readSource(core.ObjectACLPath(object))
		if err != nil {
			t.Fatal(err)
		}
		testmetadata.AssertObjectACL(t, raw, 2, testmetadata.InitialGeneralGrants(), map[string]any{"graphOperator": map[string]any{}})
	}

	if role.Values["key"] != "graphOperator" || general.Values["key"] != "general" {
		t.Fatal("role keys missing from records")
	}
	web.call("POST", web.recordsPath("Role"), objectMap{"values": objectMap{"name": "Duplicate key", "key": "graphOperator"}}, 400, nil)
	web.call("PATCH", web.recordsPath("Role")+"/"+role.ID, objectMap{"version": role.Version, "values": objectMap{"key": "changed", "name": "Must roll back"}}, 403, nil)
	if saved := web.get("Role", role.ID); saved.Version != role.Version || saved.Values["name"] != "Graph operator" || saved.Values["key"] != "graphOperator" {
		t.Fatalf("forbidden PATCH changed role: %#v", saved)
	}
	web.call("PATCH", web.recordsPath("Role")+"/"+role.ID, objectMap{"version": role.Version, "values": objectMap{"name": "Graph manager"}}, 200, nil)
	public.call("GET", public.recordsPath("Ticket"), nil, 403, nil)
	web.grantGraphModules()
	graphActions := []string{"create", "read", "update", "delete", "relate", "assign"}
	graphPolicy := map[string]any{}
	for _, action := range graphActions {
		graphPolicy[action] = map[string]any{"all": map[string]any{}}
	}
	for _, obj := range []string{"Team", "Ticket", "Tag"} {
		web.call("GET", "/api/web/admin/acl/"+obj, nil, 200, &acl)
		grants := append([]records.RoleGrant{}, grantsForRole(acl.ObjectACL, core.GeneralRoleID)...)
		for _, action := range graphActions {
			grants = append(grants, records.RoleGrant{RoleID: role.ID, Action: action, Scope: "all"})
		}
		web.call("PUT", "/api/web/admin/acl/"+obj, objectMap{"revision": acl.Revision, "ownerField": acl.OwnerField, "grants": grants}, 204, nil)
		var saved records.ObjectACL
		web.call("GET", "/api/web/admin/acl/"+obj, nil, 200, &saved)
		if len(grantsForRole(saved, role.ID)) != 6 {
			t.Fatal("object grants not persisted", saved)
		}
	}
	// Reload from the database and prove that the rejected grant did
	// not leave a second source of authority. Only a factory override can disappear on reset.
	restarted := databaseCatalogService(directory, state, db)
	if err := restarted.LoadAccepted(recordDBContext(t)); err != nil || restarted.Snapshot().Digest() != server.store.Snapshot().Digest() {
		t.Fatalf("reopen published installation: %v", err)
	}
	for _, object := range []string{"Team", "Ticket", "Tag"} {
		raw, err := readSource(core.ObjectACLPath(object))
		if err != nil {
			t.Fatal(err)
		}
		testmetadata.AssertObjectACL(t, raw, 3, testmetadata.InitialGeneralGrants(), map[string]any{"graphOperator": graphPolicy})
		policy, ok := restarted.Snapshot().ObjectACL(object)
		if !ok || len(grantsForRole(policy, role.ID)) != 6 {
			t.Fatalf("reloaded ACL for %s: %#v", object, policy)
		}
	}
	var factoryUser, modified core.ACLView
	web.call("GET", "/api/web/admin/acl/User", nil, 200, &factoryUser)
	web.call("GET", "/api/web/admin/acl/User", nil, 200, &modified)
	modified.Grants = append(grantsForRole(modified.ObjectACL, core.GeneralRoleID), records.RoleGrant{RoleID: role.ID, Action: "read", Scope: "all"})
	web.call("PUT", "/api/web/admin/acl/User", modified, 204, nil)
	web.call("PUT", "/api/web/admin/acl/User", factoryUser, 409, nil)
	var currentPolicy core.ACLView
	web.call("GET", "/api/web/admin/acl/User", nil, 200, &currentPolicy)
	if currentPolicy.Revision == factoryUser.Revision || len(grantsForRole(currentPolicy.ObjectACL, role.ID)) != 1 {
		t.Fatal("stale policy replaced the accepted grant", currentPolicy)
	}
	factoryUser.Revision = currentPolicy.Revision
	web.call("PUT", "/api/web/admin/acl/User", factoryUser, 204, nil)
	rawUser, err := readSource(core.ObjectACLPath("User"))
	if err != nil {
		t.Fatal(err)
	}
	testmetadata.AssertObjectACL(t, rawUser, 4, testmetadata.InitialGeneralGrants(), map[string]any{"graphOperator": map[string]any{}})
	// Graph operator can read the record but has no read_feed or comment grant.
	public.get("Tag", otherTag.ID)
	commentsPath := public.recordsPath("Tag") + "/" + otherTag.ID + "/comments"
	public.call("GET", commentsPath, nil, 403, nil)
	public.call("POST", commentsPath, records.CommentInput{ID: records.NewID(), Text: "Denied"}, 403, nil)
	// A lost form allocation response is replayable in the browser.
	allocation := web
	allocation.idempotencyKey = "allocate-ticket"
	if first := allocation.draft("Ticket"); first != allocation.draft("Ticket") {
		t.Fatal("draft allocation not replayed")
	}
	noCSRF := web
	noCSRF.csrf = ""
	noCSRF.call("POST", noCSRF.recordsPath("Ticket")+"/drafts", nil, 403, nil)

	type graphIDs struct{ ticket, team, first, last string }
	reserve := func() graphIDs {
		return graphIDs{web.draft("Ticket"), web.draft("Team"), web.draft("Tag"), web.draft("Tag")}
	}
	nodes := func(g graphIDs) []records.Node {
		return []records.Node{{Object: "Team", ID: g.team, Values: objectMap{"name": "Engineering"}}, {Object: "Tag", ID: g.first, Values: objectMap{"name": "Priority", "code": "early-" + g.first}}, {Object: "Tag", ID: g.last, Values: objectMap{"name": "Urgent", "code": "late-" + g.last}}}
	}
	rootValues := func(g graphIDs) objectMap {
		return objectMap{"name": "Deploy", "budgetValue": "2345.67", "budgetCurrency": "RUB", "teamId": g.team, "markers": []objectMap{{"id": g.first}, {"id": g.last}}}
	}
	graph := func(g graphIDs, raw objectMap, related []records.Node) objectMap {
		return objectMap{"id": g.ticket, "values": raw, "related": related}
	}
	assertAbsent := func(g graphIDs) {
		t.Helper()
		for _, n := range []struct{ object, id string }{{"Ticket", g.ticket}, {"Team", g.team}, {"Tag", g.first}, {"Tag", g.last}} {
			web.call("GET", web.recordsPath(n.object)+"/"+n.id, nil, 404, nil)
		}
		var count int
		if err := server.pool.QueryRow(recordDBContext(t), `SELECT count(*) FROM mpcrm_data.record_identity WHERE id::text IN ($1,$2,$3,$4)`, g.ticket, g.team, g.first, g.last).Scan(&count); err != nil || count != 0 {
			t.Fatal("failed graph has persisted identities", count, err)
		}
	}
	// A failed graph may be corrected and resubmitted with the same draft IDs.
	g := reserve()
	for _, where := range []string{"root", "child", "last leaf"} {
		related := nodes(g)
		values := rootValues(g)
		switch where {
		case "root":
			delete(values, "name")
		case "child":
			delete(related[0].Values, "name")
		case "last leaf":
			delete(related[2].Values, "name")
		}
		var problem struct {
			Error, Message string
			Issues         []records.FieldError
		}
		web.call("POST", web.recordsPath("Ticket"), graph(g, values, related), 400, &problem)
		if where == "last leaf" && (problem.Error != "validation_failed" || len(problem.Issues) != 1 || problem.Issues[0].Object != "Tag" || problem.Issues[0].ID != g.last || problem.Issues[0].Field != "name" || problem.Issues[0].Code != "required") {
			t.Fatalf("validation error did not identify the last draft and field: %+v", problem)
		}
		assertAbsent(g)
	}
	var ticket records.Row
	web.call("POST", web.recordsPath("Ticket"), graph(g, rootValues(g), nodes(g)), 201, &ticket)
	if ticket.ID != g.ticket {
		t.Fatal("draft identity changed")
	}
	loaded := public.get("Ticket", g.ticket)
	if !loaded.RelationAccess["team"].CanOpen || !ticket.RelationAccess["team"].CanOpen || loaded.Values["budgetValue"] != "2345.67" || loaded.Values["budgetCurrency"] != "RUB" || loaded.Values["teamId"] != g.team || loaded.Values["teamName"] != "Engineering" {
		t.Fatalf("incorrect flat attributes %#v", loaded.Values)
	}
	if _, nested := loaded.Values["budget"]; nested {
		t.Fatal("singular compound is nested")
	}
	assertLinks(t, loaded, "markers", map[string]string{g.first: "Priority", g.last: "Urgent"})
	for _, ref := range []struct{ object, id string }{{"Team", g.team}, {"Tag", g.first}, {"Tag", g.last}} {
		assertLinks(t, web.get(ref.object, ref.id), "tickets", map[string]string{g.ticket: "Deploy"})
	}
	// A duplicate stored key is detected by PostgreSQL while inserting this second graph.
	duplicate := reserve()
	duplicateNodes := nodes(duplicate)
	duplicateNodes[2].Values["code"] = "late-" + g.last
	web.call("POST", web.recordsPath("Ticket"), graph(duplicate, rootValues(duplicate), duplicateNodes), 400, nil)
	assertAbsent(duplicate)
	assertLinks(t, public.get("Team", g.team), "tickets", map[string]string{g.ticket: "Deploy"})

	// A real three-level path traverses the inverse FK and then the forward edge table.
	team2, child, leaf := web.draft("Team"), web.draft("Ticket"), web.draft("Tag")
	web.call("POST", web.recordsPath("Team"), objectMap{"id": team2, "values": objectMap{"name": "Quality", "tickets": []objectMap{{"id": child}}}, "related": []records.Node{
		{Object: "Ticket", ID: child, Values: objectMap{"name": "Inspect", "markers": []objectMap{{"id": leaf}}}},
		{Object: "Tag", ID: leaf, Values: objectMap{"name": "Review"}},
	}}, 201, nil)
	depthTwo := public.get("Ticket", child)
	if depthTwo.Values["teamId"] != team2 || depthTwo.Values["teamName"] != "Quality" {
		t.Fatal("inverse FK was not saved")
	}
	assertLinks(t, depthTwo, "markers", map[string]string{leaf: "Review"})
	assertLinks(t, public.get("Tag", leaf), "tickets", map[string]string{child: "Inspect"})
	testLiveCardMemberEdit(t, web, team2, depthTwo)

	// Both transports operate on the same row, revision and memberships.
	publicURL := public.recordsPath("Ticket") + "/" + g.ticket
	public.call("PATCH", publicURL, objectMap{"version": loaded.Version, "values": objectMap{"name": "Shipped"}}, 200, nil)
	web.call("PATCH", web.recordsPath("Ticket")+"/"+g.ticket, objectMap{"version": loaded.Version, "values": objectMap{"name": "Outdated"}}, 409, nil)
	latest := web.get("Ticket", g.ticket)
	if latest.Values["name"] != "Shipped" || latest.Version <= loaded.Version {
		t.Fatal("stale update changed record")
	}
	public.call("PUT", publicURL+"/relations/markers", objectMap{"version": latest.Version, "values": objectMap{"markers": []objectMap{{"id": g.last}}}}, 200, nil)
	var links records.Row
	public.call("GET", publicURL+"/relations/markers", nil, 200, &links)
	if links.ID != g.ticket || len(links.RelationAccess) != 0 || len(links.Values) != 1 {
		t.Fatal("relation read did not return a scoped record")
	}
	assertLinks(t, links, "markers", map[string]string{g.last: "Urgent"})
	assertLinks(t, web.get("Ticket", g.ticket), "markers", map[string]string{g.last: "Urgent"})
	assertLinks(t, web.get("Tag", g.first), "tickets", map[string]string{})
	// Mutating one membership preserves other links. Retrying an achieved
	// mutation with the current version does not advance either endpoint.
	targetURL := func(client recordHTTPFixture, version int64) string {
		return fmt.Sprintf("%s/%s/relations/markers/Tag/%s?version=%d", client.recordsPath("Ticket"), g.ticket, g.first, version)
	}
	before := web.get("Ticket", g.ticket)
	var linked records.Row
	public.call("PUT", targetURL(public, before.Version), nil, 200, &linked)
	if linked.ID != g.ticket || len(linked.Values) != 1 || linked.Version <= before.Version {
		t.Fatalf("invalid membership creation result: %+v", linked)
	}
	assertLinks(t, linked, "markers", map[string]string{g.first: "Priority", g.last: "Urgent"})
	targetLinked := web.get("Tag", g.first)
	assertLinks(t, targetLinked, "tickets", map[string]string{g.ticket: "Shipped"})
	var repeated records.Row
	web.call("PUT", targetURL(web, linked.Version), nil, 200, &repeated)
	if repeated.Version != linked.Version || public.get("Tag", g.first).Version != targetLinked.Version {
		t.Fatal("repeated membership creation advanced a version")
	}
	assertLinks(t, repeated, "markers", map[string]string{g.first: "Priority", g.last: "Urgent"})
	web.call("DELETE", targetURL(web, repeated.Version), nil, 204, nil)
	unlinked := public.get("Ticket", g.ticket)
	if unlinked.Version <= repeated.Version {
		t.Fatal("membership removal left source version unchanged")
	}
	assertLinks(t, unlinked, "markers", map[string]string{g.last: "Urgent"})
	targetCleared := web.get("Tag", g.first)
	assertLinks(t, targetCleared, "tickets", map[string]string{})
	public.call("DELETE", targetURL(public, unlinked.Version), nil, 204, nil)
	latest = web.get("Ticket", g.ticket)
	if latest.Version != unlinked.Version || public.get("Tag", g.first).Version != targetCleared.Version {
		t.Fatal("repeated membership removal advanced a version")
	}
	assertLinks(t, latest, "markers", map[string]string{g.last: "Urgent"})
	web.call("DELETE", web.recordsPath("Ticket")+"/"+g.ticket+"/relations/markers?version="+fmt.Sprint(latest.Version), nil, 204, nil)
	assertLinks(t, public.get("Tag", g.last), "tickets", map[string]string{})
	var list struct {
		Items         []records.Row
		Limit, Offset int
	}
	public.call("GET", public.recordsPath("Team")+"?limit=1&offset=0", nil, 200, &list)
	if len(list.Items) != 1 || list.Limit != 1 || list.Offset != 0 {
		t.Fatal("incorrect list page")
	}
	leafRow := web.get("Tag", g.first)
	public.call("DELETE", public.recordsPath("Tag")+"/"+g.first+"?version="+fmt.Sprint(leafRow.Version), nil, 204, nil)
	web.call("GET", web.recordsPath("Tag")+"/"+g.first, nil, 404, nil)
	t.Run("conditional validation on both transports", func(t *testing.T) { checkConditionalValidation(t, web, public) })
	// A blur on an unrelated field must remain possible for an old incomplete
	// row, including when a freshly required field still contains SQL NULL.
	aclFile := core.ObjectACLPath("Tag")
	beforeField, err := readSource(aclFile)
	if err != nil {
		t.Fatal(err)
	}
	web.call("GET", manager, nil, 200, &catalog)
	web.call("POST", manager, objectMap{"revision": catalog.Revision, "objects": map[string]json.RawMessage{
		"Tag": json.RawMessage(`{"settings":{"indexes":{"fields":[{"field":"code","unique":true,"dedup":true}]}},"fields":{"reference":{"type":"short_text","settings":{"required":true}},"code":{"type":"short_text"},"tickets":{"type":"relation_many"}},"relations":{"tickets":{"targets":["Ticket"],"inverseOf":"markers"}}}`),
	}}, 200, nil)
	if afterField, err := readSource(aclFile); err != nil || !bytes.Equal(afterField, beforeField) {
		t.Fatalf("adding a field rewrote the object's ACL: %v, %s", err, afterField)
	}
	for _, client := range []recordHTTPFixture{web, public} {
		legacy := client.get("Tag", g.last)
		if len(legacy.Warnings) != 1 || legacy.Warnings[0].ID != g.last || legacy.Warnings[0].Field != "reference" || legacy.Warnings[0].Code != "required" || legacy.Warnings[0].Severity != "warning" {
			t.Fatalf("missing nonblocking required warning: %#v", legacy)
		}
		var changed records.Row
		client.call("PATCH", client.recordsPath("Tag")+"/"+legacy.ID, objectMap{"version": legacy.Version, "values": objectMap{"name": "Edited on blur"}}, 200, &changed)
		if len(changed.Warnings) != 1 || changed.Warnings[0].Severity != "warning" || changed.Warnings[0].Field != "reference" {
			t.Fatal("missing warning on saved partial edit", changed)
		}
		issues := client.rejectPatch(client.recordsPath("Tag")+"/"+legacy.ID, changed.Version, objectMap{"reference": nil})
		if len(issues) != 1 || issues[0].Code != "required" || issues[0].ID != legacy.ID || issues[0].Field != "reference" {
			t.Fatal("explicit null did not identify the field", issues)
		}
		var page struct{ Items []records.Row }
		client.call("GET", client.recordsPath("Tag"), nil, 200, &page)
		for _, listed := range page.Items {
			if len(listed.Warnings) != 0 {
				t.Fatal("list must not run detail validation")
			}
		}
	}
	var tagPolicy core.ACLView
	web.call("GET", "/api/web/admin/acl/Tag", nil, 200, &tagPolicy)
	for i := range tagPolicy.Grants {
		r := &tagPolicy.Grants[i]
		if r.RoleID == role.ID && r.Action == "read" {
			r.FieldAccess = map[string]core.AccessLevel{"reference": core.AccessNone}
		}
	}
	web.call("PUT", "/api/web/admin/acl/Tag", tagPolicy, 204, nil)
	var deniedFile struct {
		GraphOperator struct {
			Read struct {
				All struct{ FieldAccess map[string]string }
			}
		}
	}
	withDeny, err := readSource(aclFile)
	if err != nil {
		t.Fatal(err)
	}
	testmetadata.ObjectACLBody(t, withDeny, 4)
	if json.Unmarshal(withDeny, &deniedFile) != nil || len(deniedFile.GraphOperator.Read.All.FieldAccess) != 1 || deniedFile.GraphOperator.Read.All.FieldAccess["reference"] != "none" {
		t.Fatalf("explicit denial missing from saved ACL: %v, %s", err, withDeny)
	}
	// A denied field cannot be probed via the count or sort path.
	for _, q := range []objectMap{
		{"fields": []string{"reference"}},
		{"countOnly": true, "filter": objectMap{"op": "isNull", "field": "reference"}},
		{"sort": []objectMap{{"field": "reference"}}},
	} {
		public.call("POST", public.recordsPath("Tag")+"/query", q, 400, nil)
	}
	hidden := public.get("Tag", g.last)
	if _, ok := hidden.Values["reference"]; ok || len(hidden.Warnings) != 0 {
		t.Fatal("hidden required field leaked through its warning", hidden)
	}
	web.call("GET", "/api/web/admin/acl/Tag", nil, 200, &tagPolicy)
	for i := range tagPolicy.Grants {
		if tagPolicy.Grants[i].RoleID == role.ID && tagPolicy.Grants[i].Action == "read" {
			tagPolicy.Grants[i].FieldAccess = nil
		}
	}
	web.call("PUT", "/api/web/admin/acl/Tag", tagPolicy, 204, nil)
	if reset, err := readSource(aclFile); err != nil || !reflect.DeepEqual(testmetadata.ObjectACLBody(t, reset, 5), testmetadata.ObjectACLBody(t, beforeField, 3)) {
		t.Fatalf("restoring inheritance left an ACL entry: %v, %s", err, reset)
	}
	stored := public.get("Tag", g.last)
	public.call("PATCH", public.recordsPath("Tag")+"/"+stored.ID, objectMap{"version": stored.Version, "values": objectMap{"reference": "filled"}}, 200, nil)
	if warnings := public.get("Tag", g.last).Warnings; len(warnings) != 0 {
		t.Fatal("stale warning", warnings)
	}

	t.Run("protected fields and discovery", func(t *testing.T) { checkProtectedAPI(t, web, public, role.ID) })
	t.Run("browser lifecycle and autosave", func(t *testing.T) { checkLifecycleAPI(t, web) })
	t.Run("task plan replay", func(t *testing.T) { testTaskPlanReplay(t, web, public) })
	t.Run("task column pages", func(t *testing.T) { testTaskColumnPages(t, web, server.login(t)) })
	t.Run("task completion", func(t *testing.T) { testTaskCompletion(t, web, server.login(t)) })
	t.Run("task title search", func(t *testing.T) { testTaskTitleSearch(t, web, public) })
	t.Run("stateful drafts", func(t *testing.T) { testRecordDraftsOverHTTP(t, server.pool, web, public) })
	t.Run("read-only General survives a missing policy source", func(t *testing.T) {
		const route = "/api/web/admin/acl/Team"
		var team core.ACLView
		web.call("GET", route, nil, 200, &team)
		team.Grants = grantsForRole(team.ObjectACL, role.ID)
		web.call("PUT", route, team, 403, nil)
		path := core.ObjectACLPath("Team")
		raw, err := readSource(path)
		if err != nil {
			t.Fatal(err)
		}
		testmetadata.AssertObjectACL(t, raw, 3, testmetadata.InitialGeneralGrants(), map[string]any{"graphOperator": graphPolicy})
		if _, err := os.Stat(filepath.Join(directory, path)); !os.IsNotExist(err) {
			t.Fatal(err)
		}
		recovered := databaseCatalogService(directory, state, db)
		if err := recovered.LoadAccepted(recordDBContext(t)); err != nil {
			t.Fatal(err)
		}
		after, err := readSource(path)
		if err != nil || !bytes.Equal(raw, after) {
			t.Fatalf("accepted ACL changed on restart: %s (%v)", after, err)
		}
		effective, ok := recovered.Snapshot().ObjectACL("Team")
		if !ok || len(grantsForRole(effective, core.GeneralRoleID)) != len(testmetadata.InitialGeneralGrants()) || len(grantsForRole(effective, role.ID)) != 6 {
			t.Fatalf("recovery changed permissions: %#v", effective)
		}
	})

	t.Run("only an administrator can initialize a related role in a draft", func(t *testing.T) {
		web, public := web, public
		web.T, public.T = t, t
		var catalog struct{ Revision string }
		web.call("GET", manager, nil, 200, &catalog)
		web.call("POST", manager, objectMap{"revision": catalog.Revision, "objects": map[string]json.RawMessage{
			"RoleEnvelope": json.RawMessage(`{"fields":{"role":{"type":"relation"}},"relations":{"role":{"targets":["Role"]}}}`),
		}}, 200, nil)
		def, err := readSource(core.ObjectACLPath("RoleEnvelope"))
		if err != nil {
			t.Fatal(err)
		}
		testmetadata.AssertObjectACL(t, def, 1, testmetadata.InitialGeneralGrants(), map[string]any{"graphOperator": map[string]any{}})
		web.grantRole("graphOperator", nil, map[string][]string{"RoleEnvelope": graphActions})
		roleID := records.NewID()
		change := objectMap{"revision": 1, "values": objectMap{"name": "With new role", "roleId": roleID}, "related": []objectMap{{"object": "Role", "id": roleID, "values": objectMap{"name": "Nested Role", "key": "nestedRole"}}}}
		public.call("POST", public.recordsPath("RoleEnvelope"), objectMap{"values": change["values"], "related": change["related"]}, 403, nil)
		id := web.draft("RoleEnvelope")
		route := web.recordsPath("RoleEnvelope") + "/drafts/" + id
		var patched struct{ Revision int64 }
		web.call("PATCH", route, change, 200, &patched)
		var saved, again records.Row
		web.call("POST", route+"/save", objectMap{"revision": patched.Revision}, 201, &saved)
		web.call("POST", route+"/save", objectMap{"revision": patched.Revision}, 201, &again)
		if saved.ID != id || again.ID != id || again.Values["roleId"] != roleID {
			t.Fatalf("unexpected draft replay: %#v", again)
		}
		if pending, err := db.PendingRoleKeys(recordDBContext(t)); err != nil || len(pending) != 0 {
			t.Fatalf("orphaned pending role %v (%v)", pending, err)
		}
		raw, err := readSource(core.ObjectACLPath("RoleEnvelope"))
		if err != nil {
			t.Fatal(err)
		}
		testmetadata.AssertObjectACL(t, raw, 3, testmetadata.InitialGeneralGrants(), map[string]any{"graphOperator": graphPolicy, "nestedRole": map[string]any{}})
	})

	t.Run("human administrator can inspect but cannot edit General", func(t *testing.T) {
		web := web
		web.T = t
		const route = "/api/web/admin/acl/roles/general"
		var view struct {
			Revision   string            `json:"revision"`
			Definition core.RoleTemplate `json:"definition"`
		}
		web.call("GET", route, nil, 200, &view)
		if view.Revision == "" || view.Definition.Objects.Actions["read"] != "all" {
			t.Fatalf("unexpected materialized General definition: %#v", view)
		}
		if raw, err := readSource(core.RoleDefinitionPath("general")); err != nil || len(raw) == 0 {
			t.Fatal("missing materialized General file", err)
		}
		public.call("GET", "/api/v1/admin/acl/roles/general", nil, 404, nil)
		withoutCSRF := web
		withoutCSRF.csrf = ""
		withoutCSRF.call("PUT", route, view, 403, nil)
		web.call("PUT", route, objectMap{"revision": view.Revision, "definition": view.Definition, core.RoleFactoryBaseKey: view.Definition}, 400, nil)
		view.Definition.Admin["crm"]["read"] = false
		web.call("PUT", route, view, 403, nil)
		view.Definition.Admin["crm"]["read"] = true
		var child records.Row
		command := objectMap{"values": objectMap{"name": "Pending sales role", "key": "pendingSalesRole"}}
		web.idempotencyKey = "role-created-before-restart"
		resume := blockPublication()
		web.call("POST", web.recordsPath("Role"), command, 503, nil)
		pending, err := db.PendingRoleKeys(recordDBContext(t))
		if err != nil || len(pending) != 1 || pending["pendingSalesRole"] == "" {
			t.Fatalf("missing role before restart: %v %v", pending, err)
		}
		resume()
		// Simulate a process restart after commit and before the role's ACL publication.
		cold := databaseCatalogService(directory, state, db)
		if err = cold.Publish(recordDBContext(t)); err != nil {
			t.Fatal(err)
		}
		web.addr = server.serve(t, cold)
		web.call("POST", web.recordsPath("Role"), command, 201, &child)
		if child.ID != pending["pendingSalesRole"] {
			t.Fatalf("restarted server returned a different role: %s", child.ID)
		}
		web.idempotencyKey = ""
		var pendingRole core.RoleInspection
		web.call("GET", "/api/web/admin/acl/roles/pendingSalesRole", nil, 200, &pendingRole)
		assertEmptyRole(t, pendingRole)
		var old struct{ Definition core.RoleTemplate }
		web.call("GET", "/api/web/admin/acl/roles/graphOperator", nil, 200, &old)
		if !old.Definition.Admin["crm"]["read"] {
			t.Fatalf("rejected edit rewrote an existing materialized role: %#v", old.Definition)
		}
	})

}

// The same JSON is consumable by browser contract tests. Real UUIDs,
// versions and the installation revision come from the HTTP responses.
func checkQuoteExample(t *testing.T, web, public recordHTTPFixture) {
	t.Helper()
	var example struct {
		Objects              map[string]json.RawMessage
		Tariff, Line, Change map[string]any
		Expected             map[string]string
	}
	b, err := os.ReadFile("testdata/quote.json")
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(b, &example); err != nil || len(example.Expected) != 4 {
		t.Fatal("invalid quote fixture", err)
	}
	const manager = "/api/web/admin/metadata"
	var catalog struct{ Revision string }
	web.call("GET", manager, nil, 200, &catalog)
	web.call("POST", manager, map[string]any{"revision": catalog.Revision, "objects": example.Objects}, 200, nil)
	var tariff, line records.Row
	public.call("POST", public.recordsPath("RateCard"), map[string]any{"values": example.Tariff}, 201, &tariff)
	example.Line["tariffId"] = tariff.ID
	web.call("POST", web.recordsPath("QuoteLine"), map[string]any{"values": example.Line}, 201, &line)
	if line.Values["captured"] != example.Tariff["price"] || line.Values["current"] != example.Tariff["price"] {
		t.Fatalf("initial rate: %v", line.Values)
	}
	current := web.get("RateCard", tariff.ID)
	web.call("PATCH", web.recordsPath("RateCard")+"/"+tariff.ID, map[string]any{"version": current.Version, "values": example.Change}, 200, nil)
	for _, f := range []recordHTTPFixture{public, web} {
		got := f.get("QuoteLine", line.ID)
		if got.Values["tariffId"] != tariff.ID {
			t.Fatal("wrong tariff reference")
		}
		for field, want := range example.Expected {
			if got.Values[field] != want {
				t.Errorf("%s.%s = %v, want %s", f.recordsPath("QuoteLine"), field, got.Values[field], want)
			}
		}
	}
	web.call("DELETE", web.recordsPath("QuoteLine")+"/"+line.ID+"?version="+fmt.Sprint(web.get("QuoteLine", line.ID).Version), nil, 204, nil)
	public.call("GET", public.recordsPath("QuoteLine")+"/"+line.ID, nil, 404, nil)
}

func checkProtectedAPI(t *testing.T, web, public recordHTTPFixture, roleID string) {
	web.T, public.T = t, t
	web.idempotencyKey, public.idempotencyKey = "", ""
	type doc = map[string]any
	const object = "MemberProfile"
	const field = "passportNumber"
	const admin = "/api/web/admin/metadata"
	const policy = "/api/web/admin/acl/" + object
	publish := func(protect bool) {
		t.Helper()
		var catalog struct{ Revision string }
		web.call("GET", admin, nil, 200, &catalog)
		definition := doc{"fields": doc{field: doc{"type": "short_text", "settings": doc{"protected": protect}}}}
		web.call("POST", admin, doc{"revision": catalog.Revision, "objects": doc{object: definition}}, 200, nil)
	}
	publish(false)
	web.grantRole("graphOperator", nil, map[string][]string{object: {"read", "create", "update"}})
	path := public.recordsPath(object)
	keyed := public
	keyed.idempotencyKey = "protected-prior-create"
	input := doc{"values": doc{"name": "Sample", field: "test value"}}
	var row records.Row
	keyed.call("POST", path, input, 201, &row)
	check := func(visible bool) {
		t.Helper()
		got := public.get(object, row.ID)
		_, present := got.Values[field]
		if present != visible || got.Values["name"] != "Sample" {
			t.Fatal("incorrect API row projection", visible)
		}
		var schema records.RecordSchema
		public.call("GET", path+"/schema", nil, 200, &schema)
		if _, ok := schema.Fields[field]; ok != visible {
			t.Fatal("schema visibility", visible)
		}
		if _, advertised := schema.Fields[field].Settings["protected"]; advertised {
			t.Fatal("runtime schema sent administrative flag")
		}
		var spec json.RawMessage
		public.call("GET", "/api/v1/openapi.json", nil, 200, &spec)
		if bytes.Contains(spec, []byte(field)) != visible {
			t.Fatal("API discovery visibility", visible)
		}
	}
	check(true)
	publish(true)
	check(false)
	keyed.call("POST", path, input, 403, nil)
	public.call("PATCH", path+"/"+row.ID, doc{"version": row.Version, "values": doc{field: nil}}, 403, nil)
	if web.get(object, row.ID).Values[field] != "test value" {
		t.Fatal("admin lost protected value")
	}
	var current core.ACLView
	web.call("GET", policy, nil, 200, &current)
	before := current
	current.Grants = append(current.Grants, core.RoleGrant{RoleID: roleID, Action: core.ProtectedFieldsAction, Scope: "all"})
	web.call("PUT", policy, current, 204, nil)
	check(true)
	var granted core.ACLView
	web.call("GET", policy, nil, 200, &granted)
	before.Revision = granted.Revision
	web.call("PUT", policy, before, 204, nil)
	check(false)
	var currentCatalog struct{ Revision string }
	web.call("GET", admin, nil, 200, &currentCatalog)
	hidden := doc{"fields": doc{field: doc{"type": "short_text", "settings": doc{"hidden": true}}}}
	web.call("POST", admin, doc{"revision": currentCatalog.Revision, "objects": doc{object: hidden}}, 200, nil)
	check(false)
	if _, present := web.get(object, row.ID).Values[field]; present {
		t.Fatal("administrator received a hidden value")
	}
	publish(false)
	check(true)
}

func checkRelatedDisplay(t *testing.T, client recordHTTPFixture, tag records.Row) {
	t.Helper()
	type body = map[string]any
	path := client.recordsPath("LineItem")
	const key = "parent:Tag.name"
	const projection = "?relatedFields=" + key
	var schema records.RecordSchema
	client.call("GET", path+"/schema"+projection, nil, 200, &schema)
	if f := schema.RelatedFields[key]; f.Type == "" || f.Update || f.Create || len(f.Attributes) != 1 || f.Attributes[0].Key != key {
		t.Fatal("related schema", f)
	}
	var page records.QueryPage
	client.call("POST", path+"/query", body{"search": "Alpha", "fields": []string{}, "relatedFields": []string{key}}, 200, &page)
	if len(page.Items) != 1 || len(page.Items[0].Values) != 0 || len(page.Items[0].RelationAccess) != 0 || page.Items[0].RelatedValues[key] != tag.Values["name"] {
		t.Fatal("related page", page)
	}
	card := path + "/" + page.Items[0].ID
	var row records.Row
	client.call("GET", card+projection+"&includeAvatar=false", nil, 200, &row)
	if row.RelatedValues[key] != tag.Values["name"] {
		t.Fatal("related card", row)
	}
	client.call("GET", card+projection+"&relatedFields="+key, nil, 400, nil)
	client.call("GET", card+"?relatedFields=", nil, 400, nil)
	client.call("GET", path+"/schema?relatedFields=parent.name", nil, 400, nil)
	if client.key != "" {
		return
	}
	var initial, edited, plain, reloaded records.DraftView
	client.call("POST", path+"/drafts"+projection, nil, 201, &initial)
	draft := path + "/drafts/" + initial.ID
	client.call("PATCH", draft+"?relatedFields=parent:Tag.missing", body{"revision": initial.Revision, "values": body{"name": "Reject"}}, 400, nil)
	client.call("PATCH", draft+projection, body{"revision": initial.Revision, "values": body{"parentId": tag.ID, "parentParentType": "Tag"}}, 200, &edited)
	client.call("GET", draft, nil, 200, &plain)
	client.call("GET", draft+projection, nil, 200, &reloaded)
	if edited.RelatedValues[key] != tag.Values["name"] || reloaded.RelatedValues[key] != edited.RelatedValues[key] || plain.RelatedValues != nil || plain.Revision != edited.Revision {
		t.Fatal("draft projection", edited, plain, reloaded)
	}
	client.call("DELETE", fmt.Sprintf("%s?revision=%d", draft, edited.Revision), nil, 204, nil)
}

// Two independent cookies exercise the browser's optimistic protocol without
// relying on a WebSocket notification or holding a transaction during review.
func TestRecordConflictAcrossSessions(t *testing.T) {
	server := newRecordTestServer(t)
	first, second := server.web, server.login(t)
	type body = map[string]any
	const manager = "/api/web/admin/metadata"
	var catalog struct{ Revision string }
	first.call("GET", manager, nil, 200, &catalog)
	first.call("POST", manager, body{"revision": catalog.Revision, "objects": map[string]json.RawMessage{
		"Sale":    json.RawMessage(`{"fields":{"price":{"type":"currency"},"owner":{"type":"relation"}},"relations":{"owner":{"targets":["Company"]}}}`),
		"Company": json.RawMessage(`{}`),
	}}, 200, nil)
	var company, sale records.Row
	first.call("POST", first.recordsPath("Company"), body{"values": body{"name": "Agency"}}, 201, &company)
	first.call("POST", first.recordsPath("Sale"), body{"values": body{"name": "Order", "priceValue": "10.00", "priceCurrency": "EUR"}}, 201, &sale)
	path := first.recordsPath("Sale") + "/" + sale.ID
	base := second.get("Sale", sale.ID)
	var changed records.Row
	first.call("PATCH", path, body{"version": sale.Version, "values": body{"priceValue": "15.00", "priceCurrency": "USD"}}, 200, &changed)
	local := body{"name": "Revised", "ownerId": company.ID, "priceValue": "18.00", "priceCurrency": "EUR"}
	var conflict struct {
		Error   string
		Current records.Row
	}
	second.call("PATCH", path, body{"version": base.Version, "values": local}, 409, &conflict)
	if conflict.Error != "record_version_conflict" || conflict.Current.Version != changed.Version ||
		conflict.Current.Values["priceCurrency"] != "USD" || conflict.Current.Values["name"] != "Order" || conflict.Current.Values["ownerId"] != nil {
		t.Fatal("missing comparison or partial write", conflict)
	}
	first.call("PATCH", path, body{"version": changed.Version, "values": body{"priceValue": "21.00", "priceCurrency": "RUB"}}, 200, &changed)
	second.call("PATCH", path, body{"version": conflict.Current.Version, "values": local}, 409, &conflict)
	if conflict.Current.Values["priceCurrency"] != "RUB" || conflict.Current.Version != changed.Version {
		t.Fatal("stale decision overwrote a later edit", conflict)
	}
	// Keep the latest compound price and apply the independent name and link.
	second.idempotencyKey = "accept-revised"
	for range 2 {
		second.call("PATCH", path, body{"version": changed.Version, "values": body{"name": "Revised", "ownerId": company.ID}}, 200, nil)
	}
	got := first.get("Sale", sale.ID)
	if got.Version != changed.Version+1 || got.Values["name"] != "Revised" || got.Values["ownerId"] != company.ID || got.Values["priceCurrency"] != "RUB" {
		t.Fatal("unexpected reconciled sale", got)
	}
}
