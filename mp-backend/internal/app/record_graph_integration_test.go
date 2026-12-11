package app

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"os"
	"path/filepath"
	"testing"
	"time"

	"mpcrm/internal/config"
	core "mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/drafts"
	"mpcrm/internal/iam"
	"mpcrm/internal/postgres"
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
		if !ok || len(link) != 2 || !expected || link["name"] != n || seen[id] {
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

func TestRecordGraphThroughBrowserAndPublicAPI(t *testing.T) {
	pool := testmetadata.Database(t)
	ctx, cancel := context.WithTimeout(t.Context(), 70*time.Second)
	defer cancel()
	conn := pool.Config().ConnConfig
	db, err := postgres.Open(ctx, config.PostgresConfig{User: conn.User, Password: conn.Password, Host: conn.Host, Port: int(conn.Port), Database: conn.Database})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	directory, state := t.TempDir(), filepath.Join(t.TempDir(), "state")
	store := databaseCatalogService(directory, state, db)
	if err = store.Publish(ctx); err != nil {
		t.Fatal(err)
	}
	repo := db.SessionRepository()
	if err = repo.Prepare(ctx, true); err != nil {
		t.Fatal(err)
	}
	sessions := iam.NewSessionManager(repo, nil, time.Hour, false)
	accounts := db.Accounts()
	client, namespace := draftredis.Client(t)
	recordsRepo := db.Records(store.Snapshot)
	draftService := drafts.NewService(drafts.NewRedisStore(client, namespace), recordsRepo)
	server, err := openHTTP(config.Config{HTTPAddress: "127.0.0.1:0", HTTPTrustedOrigin: graphOrigin}, sessions, webProviders(accounts, sessions, store), recordAPI{drafts: draftService, repository: recordsRepo, keys: accounts, snapshot: store.Snapshot})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Shutdown(context.Background())
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	web := recordHTTPFixture{T: t, addr: "http://" + server.Addr().String(), client: &http.Client{Jar: jar, Timeout: 10 * time.Second}}
	credentials := map[string]string{"login": "graph-admin@example.com", "password": rand.Text()}
	web.call("POST", "/api/web/iam/register", credentials, 201, nil)
	var token struct{ CSRFToken string }
	web.call("POST", "/api/web/iam/login/challenge", nil, 200, &token)
	web.csrf = token.CSRFToken
	web.call("POST", "/api/web/iam/login", credentials, 200, &token)
	web.csrf = token.CSRFToken
	var catalog struct{ Revision string }
	const manager = "/api/web/admin/metadata"
	web.call("GET", manager, nil, 200, &catalog)
	type objectMap = map[string]any
	web.call("POST", manager, objectMap{"revision": catalog.Revision, "objects": map[string]json.RawMessage{
		"Team":   json.RawMessage(`{"fields":{"tickets":{"type":"relation_many"}},"relations":{"tickets":{"targets":["Ticket"],"inverseOf":"team"}}}`),
		"Ticket": json.RawMessage(`{"fields":{"budget":{"type":"currency"},"team":{"type":"relation"},"tags":{"type":"relation_many"}},"relations":{"team":{"targets":["Team"]},"tags":{"targets":["Tag"]}}}`),
		"Tag":    json.RawMessage(`{"fields":{"code":{"type":"short_text","settings":{"unique":true}},"tickets":{"type":"relation_many"}},"relations":{"tickets":{"targets":["Ticket"],"inverseOf":"tags"}}}`),
	}}, 200, nil)
	var key struct{ Token, UserID string }
	web.call("POST", "/api/web/admin/api-keys", objectMap{"name": "Graph integration", "scopes": []string{"records:read", "records:write"}}, 201, &key)
	if key.Token == "" {
		t.Fatal("missing integration credential")
	}
	public := recordHTTPFixture{T: t, addr: web.addr, client: &http.Client{Timeout: 10 * time.Second}, key: key.Token}
	public.call("GET", "/api/v1/admin/metadata", nil, 404, nil)
	public.call("GET", "/api/v1/admin/acl/Ticket", nil, 404, nil)
	public.call("PUT", "/api/v1/admin/acl/Ticket", objectMap{"grants": []objectMap{}}, 404, nil)
	var acl records.ObjectACL
	web.call("GET", "/api/web/admin/acl/Ticket", nil, 200, &acl)
	if len(acl.AvailableScopes) != 2 || acl.AvailableScopes[0] != "all" || acl.AvailableScopes[1] != "own" || len(grantsForRole(acl, core.GeneralRoleID)) != len(acl.Grants) {
		t.Fatal("unexpected initial scope options", acl)
	}
	web.call("PUT", "/api/web/admin/acl/Ticket", objectMap{"grants": []objectMap{{"roleId": records.NewID(), "action": "read", "scope": "group"}}}, 400, nil)
	public.call("GET", public.recordsPath("Ticket"), nil, 403, nil)
	// General is never implicit for an API subject. Its default delete scope
	// follows the creator and is narrower than its object-wide read grant.
	general := web.get("Role", core.GeneralRoleID)
	var assigned records.Row
	web.call("PUT", fmt.Sprintf("%s/%s/relations/users/User/%s?version=%d", web.recordsPath("Role"), general.ID, key.UserID, general.Version), nil, 200, &assigned)
	var ownTag, otherTag records.Row
	public.call("POST", public.recordsPath("Tag"), objectMap{"values": objectMap{"name": "Owned"}}, 201, &ownTag)
	web.call("POST", web.recordsPath("Tag"), objectMap{"values": objectMap{"name": "Other"}}, 201, &otherTag)
	public.get("Tag", otherTag.ID)
	public.call("DELETE", fmt.Sprintf("%s/%s?version=%d", public.recordsPath("Tag"), otherTag.ID, otherTag.Version), nil, 404, nil)
	public.call("DELETE", fmt.Sprintf("%s/%s?version=%d", public.recordsPath("Tag"), ownTag.ID, ownTag.Version), nil, 204, nil)
	web.call("DELETE", fmt.Sprintf("%s/%s/relations/users/User/%s?version=%d", web.recordsPath("Role"), general.ID, key.UserID, assigned.Version), nil, 204, nil)
	public.call("GET", public.recordsPath("Tag"), nil, 403, nil)
	var role records.Row
	web.call("POST", web.recordsPath("Role"), objectMap{"values": objectMap{"name": "Graph operator", "users": []objectMap{{"id": key.UserID}}}}, 201, &role)
	for _, obj := range []string{"Team", "Ticket", "Tag"} {
		grants := append([]records.RoleGrant{}, acl.Grants...)
		for _, action := range []string{"create", "read", "update", "delete", "relate", "assign"} {
			grants = append(grants, records.RoleGrant{RoleID: role.ID, Action: action, Scope: "all"})
		}
		web.call("PUT", "/api/web/admin/acl/"+obj, objectMap{"ownerField": acl.OwnerField, "grants": grants}, 204, nil)
		var saved records.ObjectACL
		web.call("GET", "/api/web/admin/acl/"+obj, nil, 200, &saved)
		if len(grantsForRole(saved, role.ID)) != 6 {
			t.Fatal("object grants not persisted", saved)
		}
	}
	// Reload from the installation files and prove that the rejected grant did
	// not leave a second source of authority. A policy reset removes its file.
	restarted := databaseCatalogService(directory, state, db)
	if err := restarted.Publish(ctx); err != nil || restarted.Snapshot().Digest() != store.Snapshot().Digest() {
		t.Fatalf("reopen published installation: %v", err)
	}
	for _, object := range []string{"Team", "Ticket", "Tag"} {
		if info, err := os.Stat(filepath.Join(directory, "acl", object+".json")); err != nil || !info.Mode().IsRegular() {
			t.Fatalf("saved ACL file for %s: %v", object, err)
		}
		policy, ok := restarted.Snapshot().ObjectACL(object)
		if !ok || len(grantsForRole(policy, role.ID)) != 6 {
			t.Fatalf("reloaded ACL for %s: %#v", object, policy)
		}
	}
	var factoryUser records.ObjectACL
	web.call("GET", "/api/web/admin/acl/User", nil, 200, &factoryUser)
	modified := factoryUser
	modified.Grants = append(append([]records.RoleGrant{}, modified.Grants...), records.RoleGrant{RoleID: role.ID, Action: "read", Scope: "all"})
	web.call("PUT", "/api/web/admin/acl/User", modified, 204, nil)
	web.call("PUT", "/api/web/admin/acl/User", factoryUser, 204, nil)
	if _, err := os.Stat(filepath.Join(directory, "acl", "User.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("restoring factory ACL should remove User.json: %v", err)
	}
	// The same key belongs to distinct actors on these transports. Simulate
	// losing the first response and compare the UUID from the retried POST.
	var prior string
	for _, client := range []recordHTTPFixture{web, public} {
		client.idempotencyKey = "allocate-ticket"
		first := client.draft("Ticket")
		if retry := client.draft("Ticket"); retry != first || first == prior {
			t.Fatalf("draft replay or actor isolation failed: %s, %s, %s", first, retry, prior)
		}
		prior = first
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
		return objectMap{"name": "Deploy", "budgetValue": "2345.67", "budgetCurrency": "RUB", "teamId": g.team, "tags": []objectMap{{"id": g.first}, {"id": g.last}}}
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
		if err := pool.QueryRow(ctx, `SELECT count(*) FROM mpcrm_data.record_identity WHERE id::text IN ($1,$2,$3,$4)`, g.ticket, g.team, g.first, g.last).Scan(&count); err != nil || count != 0 {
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
		if where == "last leaf" && (problem.Error != "invalid_record" || len(problem.Issues) != 1 || problem.Issues[0].Object != "Tag" || problem.Issues[0].ID != g.last || problem.Issues[0].Field != "name" || problem.Issues[0].Code != "required") {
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
	if loaded.Values["budgetValue"] != "2345.67" || loaded.Values["budgetCurrency"] != "RUB" || loaded.Values["teamId"] != g.team || loaded.Values["teamName"] != "Engineering" {
		t.Fatalf("incorrect flat attributes %#v", loaded.Values)
	}
	if _, nested := loaded.Values["budget"]; nested {
		t.Fatal("singular compound is nested")
	}
	assertLinks(t, loaded, "tags", map[string]string{g.first: "Priority", g.last: "Urgent"})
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
		{Object: "Ticket", ID: child, Values: objectMap{"name": "Inspect", "tags": []objectMap{{"id": leaf}}}},
		{Object: "Tag", ID: leaf, Values: objectMap{"name": "Review"}},
	}}, 201, nil)
	depthTwo := public.get("Ticket", child)
	if depthTwo.Values["teamId"] != team2 || depthTwo.Values["teamName"] != "Quality" {
		t.Fatal("inverse FK was not saved")
	}
	assertLinks(t, depthTwo, "tags", map[string]string{leaf: "Review"})
	assertLinks(t, public.get("Tag", leaf), "tickets", map[string]string{child: "Inspect"})

	// Both transports operate on the same row, revision and memberships.
	publicURL := public.recordsPath("Ticket") + "/" + g.ticket
	public.call("PATCH", publicURL, objectMap{"version": loaded.Version, "values": objectMap{"name": "Shipped"}}, 200, nil)
	web.call("PATCH", web.recordsPath("Ticket")+"/"+g.ticket, objectMap{"version": loaded.Version, "values": objectMap{"name": "Outdated"}}, 409, nil)
	latest := web.get("Ticket", g.ticket)
	if latest.Values["name"] != "Shipped" || latest.Version <= loaded.Version {
		t.Fatal("stale update changed record")
	}
	public.call("PUT", publicURL+"/relations/tags", objectMap{"version": latest.Version, "values": objectMap{"tags": []objectMap{{"id": g.last}}}}, 200, nil)
	var links records.Row
	public.call("GET", publicURL+"/relations/tags", nil, 200, &links)
	if links.ID != g.ticket || len(links.Values) != 1 {
		t.Fatal("relation read did not return a scoped record")
	}
	assertLinks(t, links, "tags", map[string]string{g.last: "Urgent"})
	assertLinks(t, web.get("Ticket", g.ticket), "tags", map[string]string{g.last: "Urgent"})
	assertLinks(t, web.get("Tag", g.first), "tickets", map[string]string{})
	// Mutating one membership preserves other links. Retrying an achieved
	// mutation with the current version does not advance either endpoint.
	targetURL := func(client recordHTTPFixture, version int64) string {
		return fmt.Sprintf("%s/%s/relations/tags/Tag/%s?version=%d", client.recordsPath("Ticket"), g.ticket, g.first, version)
	}
	before := web.get("Ticket", g.ticket)
	var linked records.Row
	public.call("PUT", targetURL(public, before.Version), nil, 200, &linked)
	if linked.ID != g.ticket || len(linked.Values) != 1 || linked.Version <= before.Version {
		t.Fatalf("invalid membership creation result: %+v", linked)
	}
	assertLinks(t, linked, "tags", map[string]string{g.first: "Priority", g.last: "Urgent"})
	targetLinked := web.get("Tag", g.first)
	assertLinks(t, targetLinked, "tickets", map[string]string{g.ticket: "Shipped"})
	var repeated records.Row
	web.call("PUT", targetURL(web, linked.Version), nil, 200, &repeated)
	if repeated.Version != linked.Version || public.get("Tag", g.first).Version != targetLinked.Version {
		t.Fatal("repeated membership creation advanced a version")
	}
	assertLinks(t, repeated, "tags", map[string]string{g.first: "Priority", g.last: "Urgent"})
	web.call("DELETE", targetURL(web, repeated.Version), nil, 204, nil)
	unlinked := public.get("Ticket", g.ticket)
	if unlinked.Version <= repeated.Version {
		t.Fatal("membership removal left source version unchanged")
	}
	assertLinks(t, unlinked, "tags", map[string]string{g.last: "Urgent"})
	targetCleared := web.get("Tag", g.first)
	assertLinks(t, targetCleared, "tickets", map[string]string{})
	public.call("DELETE", targetURL(public, unlinked.Version), nil, 204, nil)
	latest = web.get("Ticket", g.ticket)
	if latest.Version != unlinked.Version || public.get("Tag", g.first).Version != targetCleared.Version {
		t.Fatal("repeated membership removal advanced a version")
	}
	assertLinks(t, latest, "tags", map[string]string{g.last: "Urgent"})
	web.call("DELETE", web.recordsPath("Ticket")+"/"+g.ticket+"/relations/tags?version="+fmt.Sprint(latest.Version), nil, 204, nil)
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
	// A blur on an unrelated field must remain possible for an old incomplete
	// row, including when a freshly required field still contains SQL NULL.
	web.call("GET", manager, nil, 200, &catalog)
	web.call("POST", manager, objectMap{"revision": catalog.Revision, "objects": map[string]json.RawMessage{
		"Tag": json.RawMessage(`{"fields":{"reference":{"type":"short_text","settings":{"required":true}},"code":{"type":"short_text","settings":{"unique":true}},"tickets":{"type":"relation_many"}},"relations":{"tickets":{"targets":["Ticket"],"inverseOf":"tags"}}}`),
	}}, 200, nil)
	for _, client := range []recordHTTPFixture{web, public} {
		legacy := client.get("Tag", g.last)
		if len(legacy.Warnings) != 1 || legacy.Warnings[0].ID != g.last || legacy.Warnings[0].Field != "reference" || legacy.Warnings[0].Code != "required" {
			t.Fatalf("missing nonblocking required warning: %#v", legacy)
		}
		var changed records.Row
		client.call("PATCH", client.recordsPath("Tag")+"/"+legacy.ID, objectMap{"version": legacy.Version, "values": objectMap{"name": "Edited on blur"}}, 200, &changed)
		var webProblem struct{ Issues []records.FieldError }
		var apiProblem struct {
			Error struct{ Issues []records.FieldError }
		}
		var response any = &webProblem
		if client.key != "" {
			response = &apiProblem
		}
		client.call("PATCH", client.recordsPath("Tag")+"/"+legacy.ID, objectMap{"version": changed.Version, "values": objectMap{"reference": nil}}, 400, response)
		issues := webProblem.Issues
		if client.key != "" {
			issues = apiProblem.Error.Issues
		}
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
	var tagPolicy records.ObjectACL
	web.call("GET", "/api/web/admin/acl/Tag", nil, 200, &tagPolicy)
	for i := range tagPolicy.Grants {
		r := &tagPolicy.Grants[i]
		if r.RoleID == role.ID && r.Action == "read" {
			r.FieldAccess = map[string]bool{"reference": false}
		}
	}
	web.call("PUT", "/api/web/admin/acl/Tag", tagPolicy, 204, nil)
	hidden := public.get("Tag", g.last)
	if _, ok := hidden.Values["reference"]; ok || len(hidden.Warnings) != 0 {
		t.Fatal("hidden required field leaked through its warning", hidden)
	}
	for i := range tagPolicy.Grants {
		if tagPolicy.Grants[i].RoleID == role.ID && tagPolicy.Grants[i].Action == "read" {
			tagPolicy.Grants[i].FieldAccess = nil
		}
	}
	web.call("PUT", "/api/web/admin/acl/Tag", tagPolicy, 204, nil)
	stored := public.get("Tag", g.last)
	public.call("PATCH", public.recordsPath("Tag")+"/"+stored.ID, objectMap{"version": stored.Version, "values": objectMap{"reference": "filled"}}, 200, nil)
	if warnings := public.get("Tag", g.last).Warnings; len(warnings) != 0 {
		t.Fatal("stale warning", warnings)
	}

	t.Run("stateful drafts", func(t *testing.T) { testRecordDraftsOverHTTP(t, pool, web, public) })
}
