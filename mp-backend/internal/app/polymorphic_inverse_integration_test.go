package app

import (
	"crypto/rand"
	"fmt"
	"net/http"
	"net/http/cookiejar"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"mpcrm/internal/config"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
	"mpcrm/internal/postgres"
	testmetadata "mpcrm/internal/testutil/metadata"
	"mpcrm/resources"
)

// Start with an accepted catalog and live rows predating inverse generation.
func TestPolymorphicInverseUpgrade(t *testing.T) {
	ctx := t.Context()
	conn := testmetadata.Database(t).Config().ConnConfig
	db, err := postgres.Open(ctx, config.PostgresConfig{User: conn.User, Password: conn.Password, Host: conn.Host, Port: int(conn.Port), Database: conn.Database})
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	root, state := t.TempDir(), filepath.Join(t.TempDir(), "state")
	dir := filepath.Join(root, "definition", "objects")
	if err = os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	for object, doc := range map[string]string{
		"Item":    `{"settings":{"pluralLabel":"Items","translations":{"ru":{"pluralLabel":"Позиции"}}},"fields":{"owner":{"type":"parent","settings":{"allowCreate":false}}},"relations":{"owner":{"targets":["Order","Project"]}}}`,
		"Order":   `{"fields":{"items":{"type":"short_text"},"items2Ids":{"type":"short_text"}}}`,
		"Project": `{}`,
	} {
		if err = os.WriteFile(filepath.Join(dir, object+".json"), []byte(doc), 0600); err != nil {
			t.Fatal(err)
		}
	}
	legacy, err := metadata.Load(resources.Factory(), os.DirFS(root))
	if err != nil {
		t.Fatal(err)
	}
	if err = db.PublishCatalog(ctx, legacy, true); err != nil {
		t.Fatal(err)
	}
	accounts := db.Accounts()
	const login = "legacy@example.com"
	password := rand.Text()
	if err = iam.NewRegistration(accounts).Register(ctx, login, password, nil); err != nil {
		t.Fatal(err)
	}
	uid, _, err := accounts.Credential(ctx, login)
	if err != nil {
		t.Fatal(err)
	}
	old := db.Records(func() *metadata.Catalog { return legacy })
	type body = map[string]any
	add := func(object string, values body) records.Row {
		t.Helper()
		row, err := old.Create(ctx, iam.Principal{SubjectID: uid}, object, records.Change{Values: values})
		if err != nil {
			t.Fatal(err)
		}
		return row
	}
	order := add("Order", body{"name": "First", "items": "Keep"})
	project := add("Project", body{"name": "Second"})
	first := add("Item", body{"name": "A", "ownerId": order.ID, "ownerParentType": "Order"})
	second := add("Item", body{"name": "B", "ownerId": project.ID, "ownerParentType": "Project"})

	store := databaseCatalogService(root, state, db)
	if err = store.Publish(ctx); err != nil {
		t.Fatal(err)
	}
	repo := db.SessionRepository()
	if err = repo.Prepare(ctx, true); err != nil {
		t.Fatal(err)
	}
	sessions := iam.NewSessionManager(repo, nil, time.Hour, false)
	repository := db.Records(store.Snapshot)
	server, err := openHTTP(config.Config{HTTPAddress: "127.0.0.1:0", HTTPTrustedOrigin: graphOrigin}, sessions, webProviders(accounts, sessions, store, repository), recordAPI{repository: repository, keys: accounts, snapshot: store.Snapshot})
	if err != nil {
		t.Fatal(err)
	}
	defer server.Shutdown(ctx)
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	web := recordHTTPFixture{T: t, addr: "http://" + server.Addr().String(), client: &http.Client{Jar: jar, Timeout: 10 * time.Second}}
	var token struct{ CSRFToken string }
	web.call("POST", "/api/web/iam/login/challenge", nil, 200, &token)
	web.csrf = token.CSRFToken
	web.call("POST", "/api/web/iam/login", body{"login": login, "password": password}, 200, &token)
	web.csrf = token.CSRFToken
	check := func(enabled bool) {
		t.Helper()
		current := web.get("Order", order.ID)
		if current.Values["items"] != "Keep" {
			t.Fatal("occupied field overwritten", current)
		}
		assertLinks(t, current, "items3", map[string]string{first.ID: "A"})
		assertLinks(t, web.get("Project", project.ID), "items", map[string]string{second.ID: "B"})
		for object, key := range map[string]string{"Order": "items3", "Project": "items", "Item": "owner"} {
			var schema records.RecordSchema
			web.call("GET", web.recordsPath(object)+"/schema", nil, 200, &schema)
			field := schema.Fields[key]
			var want []string
			if enabled && object != "Item" {
				want = []string{"Item"}
			}
			if !field.EditCreation || !slices.Equal(field.CreateTargets, want) || string(field.Settings["allowCreate"]) != fmt.Sprint(len(want) > 0) {
				t.Fatal(object, key, field)
			}
			if object != "Item" && field.InverseField != "owner" {
				t.Fatal("missing inverse hint", field)
			}
		}
	}
	const manager = "/api/web/admin/metadata"
	export := func() map[string]metadata.Object {
		t.Helper()
		var source struct{ Objects map[string]metadata.Object }
		for _, key := range []string{"Item", "Order", "Project"} {
			web.call("POST", "/api/web/admin/configuration/export", body{"objects": []string{key}, "sourceOnly": true}, 200, &source)
		}
		return source.Objects
	}
	if export()["Item"].Relations["owner"].CascadeDelete || store.Snapshot().Translations("Order")["ru"].Fields["items3"] != "Позиции" {
		t.Fatal("upgrade changed cascade or lost the localized inverse caption")
	}
	for _, enabled := range []bool{false, true, false} {
		docs := export()
		item := docs["Item"]
		link := item.Relations["owner"]
		if enabled != link.CascadeDelete {
			link.CascadeDelete = enabled
			item.Relations["owner"] = link
			orderDoc := docs["Order"]
			orderDoc.Fields["items3"].Settings["allowCreate"] = []byte(fmt.Sprint(enabled))
			orderDoc.Fields["items3"].Settings["label"] = []byte(`"Purchased items"`)
			web.call("POST", manager, body{"revision": store.Snapshot().Digest(), "objects": body{"Item": item, "Order": orderDoc}}, 200, nil)
		}
		check(enabled)
		digest := store.Snapshot().Digest()
		if err = store.Publish(ctx); err != nil || store.Snapshot().Digest() != digest {
			t.Fatal("upgrade repeated", err)
		}
		check(enabled)
		after := export()
		if after["Item"].Relations["owner"].CascadeDelete != enabled || len(after["Order"].Relations) != 1 || len(after["Project"].Relations) != 1 {
			t.Fatal("lost cascade setting or duplicated a field", after)
		}
		if !enabled {
			continue
		}
		if string(after["Order"].Fields["items3"].Settings["label"]) != `"Purchased items"` {
			t.Fatal("lost manual label")
		}
		// A queued autosave may still carry the source from before generation.
		stale := after["Order"]
		delete(stale.Fields, "items3")
		delete(stale.Relations, "items3")
		delete(stale.Settings, "translations")
		web.call("POST", manager, body{"revision": store.Snapshot().Digest(), "objects": body{"Order": stale}}, 200, nil)
		if string(export()["Order"].Fields["items3"].Settings["label"]) != `"Purchased items"` || store.Snapshot().Translations("Order")["ru"].Fields["items3"] != "Позиции" {
			t.Fatal("autosave dropped the accepted inverse")
		}
		check(enabled)
		// Submit only the source assignment, just like the browser's linked card.
		id := records.NewID()
		web.call("PATCH", web.recordsPath("Order")+"/"+order.ID, body{
			"version": order.Version,
			"values":  body{"items3": []body{{"id": first.ID}, {"id": id}}},
			"related": []body{{"object": "Item", "id": id, "values": body{"name": "Added"}}},
		}, 200, nil)
		added := web.get("Item", id)
		if added.Values["ownerId"] != order.ID || added.Values["ownerParentType"] != "Order" {
			t.Fatal("missing prefilled owner", added)
		}
		before := web.get("Order", order.ID)
		assertLinks(t, before, "items3", map[string]string{first.ID: "A", id: "Added"})
		web.call("PATCH", web.recordsPath("Item")+"/"+id, body{"version": added.Version, "values": body{"ownerId": project.ID, "ownerParentType": "Project"}}, 200, nil)
		a, b := web.get("Order", order.ID), web.get("Project", project.ID)
		assertLinks(t, a, "items3", map[string]string{first.ID: "A"})
		assertLinks(t, b, "items", map[string]string{second.ID: "B", id: "Added"})
		if a.Version <= before.Version || b.Version <= project.Version {
			t.Fatal("moving the item did not invalidate both parents", a.Version, b.Version)
		}
		moved := web.get("Item", id)
		web.call("PATCH", web.recordsPath("Item")+"/"+id, body{"version": moved.Version, "values": body{"ownerId": nil, "ownerParentType": nil}}, 200, nil)
		if web.get("Item", id).Values["ownerId"] != nil {
			t.Fatal("clearing the owner failed")
		}
	}
	// Enabling Order must not lift the existing ban for Project or for Item.
	item := export()["Item"]
	item.Fields["owner"].Settings["allowCreate"] = []byte("true")
	item.Fields["owner"].Settings["disabledCreateTargets"] = []byte(`["Project"]`)
	web.call("POST", manager, body{"revision": store.Snapshot().Digest(), "objects": body{"Item": item}}, 200, nil)
	if err = store.Publish(ctx); err != nil {
		t.Fatal(err)
	}
	var view records.RecordSchema
	web.call("GET", web.recordsPath("Item")+"/schema", nil, 200, &view)
	owner := view.Fields["owner"]
	if !slices.Equal(owner.CreateTargets, []string{"Order"}) || !slices.Equal(owner.Targets, []string{"Order", "Project"}) {
		t.Fatal("mixed parent creation", owner)
	}
	for object, field := range map[string]string{"Order": "items3", "Project": "items"} {
		var peer records.RecordSchema
		web.call("GET", web.recordsPath(object)+"/schema", nil, 200, &peer)
		if len(peer.Fields[field].CreateTargets) != 0 {
			t.Fatal("creation leaked to the opposite endpoint", object)
		}
	}
	// A new multi-parent relation shares its edge table with the generated
	// inverse even when a target's factory policy forbids manual fields.
	web.call("POST", manager, body{"revision": store.Snapshot().Digest(), "objects": body{
		"Note": body{"fields": body{"parents": body{"type": "parent_many", "settings": body{"allowCreate": false}}},
			"relations": body{"parents": body{"targets": []string{"Order", "Project", "User"}}}},
	}}, 200, nil)
	var orderView records.RecordSchema
	web.call("GET", web.recordsPath("Order")+"/schema", nil, 200, &orderView)
	if !slices.Equal(orderView.Fields["notes"].CreateTargets, []string{"Note"}) {
		t.Fatal("new relation copied the opposite creation setting")
	}
	var note records.Row
	web.call("POST", web.recordsPath("Note"), body{"values": body{"name": "Both", "parents": []body{
		{"id": order.ID, "parentType": "Order"}, {"id": uid, "parentType": "User"},
	}}}, 201, &note)
	assertLinks(t, web.get("Order", order.ID), "notes", map[string]string{note.ID: "Both"})
	var user records.RecordSchema
	web.call("GET", web.recordsPath("User")+"/schema", nil, 200, &user)
	var locked string
	for key, field := range user.Fields {
		if slices.Equal(field.Targets, []string{"Note"}) {
			if field.EditCreation || field.Update || field.Create {
				t.Fatal("opened a protected user field", field)
			}
			locked = key
		}
	}
	if locked == "" {
		t.Fatal("no reverse field on protected target")
	}
	assertLinks(t, web.get("User", uid), locked, map[string]string{note.ID: "Both"})
}
