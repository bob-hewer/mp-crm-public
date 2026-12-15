package postgres

import (
	"encoding/json"
	"testing"

	"mpcrm/internal/core/preferences"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/transfer"
)

func TestRestoreArchiveAppearance(t *testing.T) {
	f := publishedFactoryFixture(t)
	ctx := t.Context()
	accounts := f.db.Accounts()
	id, verifier, err := accounts.Credential(ctx, "planadmin")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := accounts.SavePersonal(ctx, f.actor, preferences.Theme, 0, preferences.Personal{
		Values: preferences.Values{"locale": json.RawMessage(`"en"`)},
	}); err != nil {
		t.Fatal(err)
	}
	type obj = map[string]any
	admin := records.NewID()
	archive := migrationArchive(t, obj{
		"access":              obj{},
		"records:User":        obj{admin: obj{"identity": obj{"id": admin}, "values": obj{"record_id": admin, "accountType": "human", "displayName": "Owner", "isSystemAdministrator": true}, "relations": obj{}}},
		"instancePreferences": obj{"accentColor": "#2563eb"},
		"preferences": obj{"mp_user_preference/1": obj{
			"user_id": admin, "values_json": `{"scopes":{"global":{"theme":"dark","accentColor":"#14B8A6"},"localization":{"language":"ru-RU"}}}`,
		}},
		"entity:Client": obj{"key": "Client", "formatVersion": 2, "titleField": "name", "fields": obj{"name": obj{"type": "short_text"}}},
		"translations":  obj{"ru-RU": obj{"common": obj{}, "entities": obj{"Client": obj{"singular": "Клиент", "fields": obj{"name": "Клиент по договору"}}}}},
	})
	process := func(digest string) (transfer.Review, error) {
		return archive.Process(ctx, f.actor, transfer.Selection{Restore: true}, digest, f.catalog, f.repo)
	}
	preview, err := process("")
	if err != nil || len(preview.Warnings) != 0 {
		t.Fatal(err, preview.Warnings)
	}
	before, err := accounts.ReadPreferences(ctx, f.actor, preferences.Theme)
	if err != nil || len(before.Defaults.Values) != 0 || len(before.Personal.Values) != 1 {
		t.Fatal(err, before)
	}
	if _, err := process(preview.Digest); err != nil {
		t.Fatal(err)
	}
	f.launch(t)
	if after, secret, err := accounts.Credential(ctx, "planadmin"); err != nil || after != id || secret != verifier {
		t.Fatal("administrator credential changed", err)
	}
	theme, err := accounts.ReadPreferences(ctx, f.actor, preferences.Theme)
	if err != nil || string(theme.Defaults.Values["locale"]) != `"ru"` || string(theme.Defaults.Values["mode"]) != `"system"` ||
		string(theme.Personal.Values["locale"]) != `"en"` || string(theme.Personal.Values["mode"]) != `"dark"` {
		t.Fatal(err, theme)
	}
	workspace, err := accounts.ReadPreferences(ctx, f.actor, preferences.Workspace)
	if err != nil || string(workspace.Defaults.Values["timeZone"]) != `"UTC"` || string(workspace.Defaults.Values["accentColor"]) != `"blue"` ||
		string(workspace.Personal.Values["accentColor"]) != `"teal"` || workspace.Personal.Values["timeZone"] != nil {
		t.Fatal(err, workspace)
	}
	ru := f.catalog.Snapshot().Translations("Client")["ru"]
	if ru.Label != "Клиент" || ru.Fields["name"] != "Клиент по договору" {
		t.Fatal(ru)
	}
}
