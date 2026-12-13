package postgres

import (
	"errors"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/storage"
	"mpcrm/internal/iam"
)

func TestProtectedFieldsRequireAdditionalObjectGrant(t *testing.T) {
	ctx := t.Context()
	repo, pool, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Client.json": {Data: []byte(`{"fields":{
			"contact":{"type":"short_text","settings":{"protected":true}},
			"price":{"type":"currency","settings":{"protected":true}}
		}}`)},
	})
	human := discussionMember(t, repo, admin, "staff@example.com")
	accounts := (&Service{sessionPool: pool}).Accounts()
	key, err := accounts.IssueRecordKey(ctx, admin, "Integration", []string{iam.RecordReadScope, iam.RecordWriteScope})
	if err != nil {
		t.Fatal(err)
	}
	api, err := accounts.AuthenticateKey(ctx, key.Token)
	if err != nil {
		t.Fatal(err)
	}
	member := func(id string) map[string]any { return map[string]any{"id": id} }
	editor := fCreate(t, repo, admin, "Role", map[string]any{"key": "editor", "name": "Editor", "users": []any{member(human.SubjectID), member(api.SubjectID)}})
	extra := fCreate(t, repo, admin, "Role", map[string]any{"key": "sensitive", "name": "Sensitive"})
	team := fCreate(t, repo, admin, "Group", map[string]any{"name": "Staff", "users": []any{member(human.SubjectID)}})
	grant := func(action string) records.RoleGrant {
		return records.RoleGrant{RoleID: editor.ID, Action: action, Scope: "all", FieldAccess: map[string]metadata.AccessLevel{"price": metadata.AccessOwn}}
	}
	policy := records.ObjectACL{Grants: []records.RoleGrant{
		grant("read"), grant("update"), grant("read_feed"),
		{RoleID: editor.ID, Action: "create", Scope: "all"},
	}}
	if err = repo.publishACL(ctx, admin, "Client", policy); err != nil {
		t.Fatal(err)
	}
	row := fCreate(t, repo, admin, "Client", map[string]any{"name": "First", "contact": "desk", "priceValue": "5.25", "priceCurrency": "USD"})
	query := records.Query{Fields: []string{"contact"}, FilterText: `contact = "desk"`}
	denied := func(p iam.Principal) {
		t.Helper()
		schema, err := repo.RecordSchema(ctx, p, "Client")
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := schema.Fields["contact"]; ok || !schema.Fields["name"].Update {
			t.Fatal("expected editable name and no contact")
		}
		got, err := repo.Get(ctx, p, "Client", row.ID)
		if err != nil || got.Values["name"] != "First" {
			t.Fatal(got, err)
		}
		if _, ok := got.Values["contact"]; ok {
			t.Fatal("ungranted value included in card")
		}
		for _, q := range []records.Query{query, {FilterText: `not contact = "desk"`, CountOnly: true}, {Sort: []records.QuerySort{{Field: "contact"}}}} {
			if _, err := repo.Query(ctx, p, "Client", q); !errors.Is(err, records.ErrInvalid) {
				t.Fatalf("expected private projection, filter or sort to be unavailable, got %v", err)
			}
		}
		if _, err := repo.Create(ctx, p, "Client", records.Change{Values: map[string]any{"name": "Another", "contact": "desk"}}); !errors.Is(err, records.ErrForbidden) {
			t.Fatal("created a protected value", err)
		}
		for _, value := range []any{"replacement", nil} {
			change := records.Change{Version: row.Version, Values: map[string]any{"name": "changed", "contact": value}}
			if _, err := repo.Update(ctx, p, "Client", row.ID, change); !errors.Is(err, records.ErrForbidden) {
				t.Fatal("protected edit or clear", err)
			}
		}
	}
	history := func(visible bool) {
		t.Helper()
		page, err := repo.History(ctx, human, records.Ref{Object: "Client", ID: row.ID}, records.HistoryQuery{Field: "contact"})
		if err != nil {
			t.Fatal(err)
		}
		if visible {
			if len(page.Items) != 1 || page.Items[0].After["contact"] != "desk" {
				t.Fatal("expected original value in authorized history")
			}
		} else if len(page.Items) != 0 || page.NextBefore != 0 {
			t.Fatal("protected value in history after filtering by field")
		}
	}
	denied(human)
	denied(api)
	history(false)
	unchanged, err := repo.Get(ctx, admin, "Client", row.ID)
	if err != nil || unchanged.Version != row.Version || unchanged.Values["name"] != "First" || unchanged.Values["contact"] != "desk" {
		t.Fatal(unchanged, err)
	}

	// The additional grant can come from a different role than the one
	// granting ordinary read/update rights. A membership change is live.
	policy.Grants = append(policy.Grants, records.RoleGrant{RoleID: extra.ID, Action: metadata.ProtectedFieldsAction, Scope: "all"})
	if err = repo.publishACL(ctx, admin, "Client", policy); err != nil {
		t.Fatal(err)
	}
	team, err = repo.ChangeLink(ctx, admin, "Group", team.ID, "roles", records.Ref{Object: "Role", ID: extra.ID}, true, team.Version)
	if err != nil {
		t.Fatal(err)
	}
	denied(api)
	history(true)
	seen, err := repo.EditorPage(ctx, human, "Client", "", []string{"contact"}, "")
	if err != nil || !seen.Schema.Fields["contact"].Update || seen.ETag == "" {
		t.Fatal(seen, err)
	}
	page, err := repo.Query(ctx, human, "Client", query)
	if err != nil || len(page.Items) != 1 || page.Items[0].Values["contact"] != "desk" {
		t.Fatal(page, err)
	}
	if _, err = repo.ChangeLink(ctx, admin, "Group", team.ID, "roles", records.Ref{Object: "Role", ID: extra.ID}, false, team.Version); err != nil {
		t.Fatal(err)
	}
	lost, err := repo.EditorPage(ctx, human, "Client", "", []string{"contact"}, seen.ETag)
	if err != nil || lost.Unchanged || len(lost.Schema.Fields) != 0 || lost.ETag == seen.ETag {
		t.Fatal("old schema reused after group revocation", lost, err)
	}
	denied(human)
	history(false)

	row, err = repo.Update(ctx, human, "Client", row.ID, records.Change{Version: row.Version, Values: map[string]any{"name": "Renamed"}})
	if err != nil || row.Values["name"] != "Renamed" {
		t.Fatal(row, err)
	}
	if _, ok := row.Values["contact"]; ok {
		t.Fatal("protected value in response to an unrelated edit")
	}

	extra, err = repo.Get(ctx, admin, "Role", extra.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = repo.ChangeLink(ctx, admin, "Role", extra.ID, "users", records.Ref{Object: "User", ID: api.SubjectID}, true, extra.Version); err != nil {
		t.Fatal(err)
	}
	direct, err := repo.Get(ctx, api, "Client", row.ID)
	if err != nil || direct.Values["contact"] != "desk" {
		t.Fatal(direct, err)
	}
	for _, k := range []string{"priceValue", "priceCurrency"} {
		if _, ok := direct.Values[k]; ok {
			t.Fatal("extra permission widened owner-only read", k)
		}
	}
	if _, err = repo.Update(ctx, api, "Client", row.ID, records.Change{Version: row.Version, Values: map[string]any{"priceValue": "5.26", "priceCurrency": "USD"}}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("extra permission widened owner-only update", err)
	}
	own := fCreate(t, repo, api, "Client", map[string]any{"name": "Second", "contact": "mobile", "priceValue": "5.26", "priceCurrency": "USD"})
	if own.Values["priceValue"] != "5.26" || own.Values["priceCurrency"] != "USD" {
		t.Fatal(own)
	}
	changed, err := repo.Update(ctx, api, "Client", row.ID, records.Change{Version: row.Version, Values: map[string]any{"contact": "changed"}})
	if err != nil || changed.Values["contact"] != "changed" {
		t.Fatal(changed, err)
	}
	if _, err = repo.Update(ctx, api, "Client", row.ID, records.Change{Version: changed.Version, Values: map[string]any{"contact": nil}}); err != nil {
		t.Fatal(err)
	}
	cleared, err := repo.Get(ctx, admin, "Client", row.ID)
	if err != nil || cleared.Values["contact"] != nil || cleared.Values["priceValue"] != "5.25" {
		t.Fatal(cleared, err)
	}
}

func TestProtectedFieldResultsAndRelationLabelsAreIndependent(t *testing.T) {
	ctx := t.Context()
	repo, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Client.json": {Data: []byte(`{
			"settings":{"titleField":"display"},
			"fields":{
				"display":{"type":"short_text","settings":{"protected":true}},
				"publicResult":{"type":"expression","settings":{"expressionTemplate":{"source":"{display}"}}},
				"privateResult":{"type":"expression","settings":{"protected":true,"expressionTemplate":{"source":"{display}"}}}
			}
		}`)},
		"definition/objects/Invoice.json": {Data: []byte(`{
			"fields":{"client":{"type":"relation"},"payer":{"type":"relation","settings":{"protected":true}}},
			"relations":{"client":{"targets":["Client"]},"payer":{"targets":["Client"]}}
		}`)},
	})
	human := discussionMember(t, repo, admin, "reader@example.com")
	role := fCreate(t, repo, admin, "Role", map[string]any{"key": "reader", "name": "Reader", "users": []any{map[string]any{"id": human.SubjectID}}})
	client := fCreate(t, repo, admin, "Client", map[string]any{"name": "Client", "display": "Name"})
	invoice := fCreate(t, repo, admin, "Invoice", map[string]any{"name": "Invoice", "clientId": client.ID, "payerId": client.ID})
	read := records.ObjectACL{Grants: []records.RoleGrant{{RoleID: role.ID, Action: "read", Scope: "all"}}}
	if err := repo.publishACL(ctx, admin, "Invoice", read); err != nil {
		t.Fatal(err)
	}
	for _, canOpen := range []bool{false, true} {
		if canOpen {
			if err := repo.publishACL(ctx, admin, "Client", read); err != nil {
				t.Fatal(err)
			}
		}
		got, err := repo.Get(ctx, human, "Invoice", invoice.ID)
		if err != nil || got.Values["clientName"] != "Name" || got.RelationAccess["client"].CanOpen != canOpen {
			t.Fatal(got, err)
		}
		if _, ok := got.RelationAccess["payer"]; ok {
			t.Fatal("protected relation projected a hint")
		}
		for _, k := range []string{"payerId", "payerName"} {
			if _, ok := got.Values[k]; ok {
				t.Fatal("protected relation projected", k)
			}
		}
	}
	got, err := repo.Get(ctx, human, "Client", client.ID)
	if err != nil || got.Values["publicResult"] != "Name" {
		t.Fatal(got, err)
	}
	schema, err := repo.RecordSchema(ctx, human, "Client")
	if err != nil || schema.TitleField != "" {
		t.Fatal(schema, err)
	}
	for _, k := range []string{"display", "privateResult"} {
		if _, ok := schema.Fields[k]; ok {
			t.Fatal("protected field in schema", k)
		}
		if _, ok := got.Values[k]; ok {
			t.Fatal("protected field in card", k)
		}
	}
	if result, ok := schema.Fields["publicResult"]; !ok || result.Program != nil {
		t.Fatal("expected independent result without private program", result)
	}
	if _, err = repo.Query(ctx, human, "Client", records.Query{Search: "Name"}); !errors.Is(err, records.ErrInvalid) {
		t.Fatal("searched a protected title", err)
	}

	// A read-only grant on Client stays read-only and cannot unlock Invoice.payer.
	read.Grants = append(read.Grants, records.RoleGrant{RoleID: role.ID, Action: metadata.ProtectedFieldsAction, Scope: "all"})
	if err = repo.publishACL(ctx, admin, "Client", read); err != nil {
		t.Fatal(err)
	}
	schema, err = repo.RecordSchema(ctx, human, "Client")
	if err != nil || schema.TitleField != "display" || schema.Fields["display"].Update || schema.Fields["display"].Create {
		t.Fatal(schema, err)
	}
	if _, err = repo.Update(ctx, human, "Client", client.ID, records.Change{Version: client.Version, Values: map[string]any{"display": nil}}); !errors.Is(err, records.ErrForbidden) {
		t.Fatal("extra permission granted an update", err)
	}
	got, err = repo.Get(ctx, human, "Invoice", invoice.ID)
	if _, ok := got.Values["payerId"]; err != nil || ok || got.Values["clientId"] != client.ID {
		t.Fatal(got, err)
	}
}

func TestProtectedUploadChecksTheFieldBeforeStaging(t *testing.T) {
	ctx := t.Context()
	r, _, admin := aclRecordFixture(t, fstest.MapFS{
		"definition/objects/Account.json": {Data: []byte(`{"fields":{"docs":{"type":"attachments","settings":{"protected":true}},"photo":{"type":"image","settings":{"protected":true,"mode":"avatar"}}}}`)},
	})
	actor := discussionMember(t, r, admin, "files@example.com")
	fCreate(t, r, admin, "Group", map[string]any{"name": "Readers", "roles": []any{map[string]any{"id": metadata.GeneralRoleID}}, "users": []any{map[string]any{"id": actor.SubjectID}}})
	row := fCreate(t, r, admin, "Account", map[string]any{"name": "Client"})
	var policy records.ObjectACL
	for _, action := range []string{"create", "read", "update", "attach"} {
		policy.Grants = append(policy.Grants, records.RoleGrant{RoleID: metadata.GeneralRoleID, Action: action, Scope: "all"})
	}
	for _, allowed := range []bool{false, true} {
		if allowed {
			policy.Grants = append(policy.Grants, records.RoleGrant{RoleID: metadata.GeneralRoleID, Action: metadata.ProtectedFieldsAction, Scope: "all"})
		}
		if err := r.publishACL(ctx, admin, "Account", policy); err != nil {
			t.Fatal(err)
		}
		for _, id := range []string{"", row.ID} {
			for _, field := range []string{"docs", "photo"} {
				isImage, err := r.CheckTarget(ctx, actor, storage.Target{Object: "Account", RecordID: id, Field: field, Name: "test.png"})
				if allowed && (err != nil || isImage != (field == "photo")) || !allowed && !errors.Is(err, records.ErrForbidden) {
					t.Errorf("target %s, existing %v, allowed %v: %v", field, id != "", allowed, err)
				}
			}
		}
	}
}
