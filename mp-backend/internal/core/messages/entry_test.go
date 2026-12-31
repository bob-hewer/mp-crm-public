package messages

import (
	"reflect"
	"testing"
)

func TestEntryOverrides(t *testing.T) {
	got := EntryOverrides(map[string]map[string]string{
		"en": {
			"auth.signIn":   "{@app.name}",
			"app.name":      "Public",
			"auth.password": "{@auth.login}",
			"auth.login":    "{@auth.signOut}",
			"auth.signOut":  "Private",
			"auth.future":   "Unknown",
			"auth.create":   "{missing}",
		},
		"ru":      {"auth.resetTitle": "Сброс", "feedback.dismissMessage": "Закрыть"},
		"unknown": {"app.name": "Private"},
	})
	want := map[string]map[string]string{
		"en": {"auth.signIn": "{@app.name}", "app.name": "Public"},
		"ru": {"auth.resetTitle": "Сброс", "feedback.dismissMessage": "Закрыть"},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("public messages = %v", got)
	}
}

func TestValidOverridesProtectsEntryReferences(t *testing.T) {
	for _, target := range []string{"auth.signIn", "app.name"} {
		edits := map[string]string{"auth.signIn": "{@app.name}", target: "{@workflows.actions}"}
		if ValidOverrides("en", nil, edits) {
			t.Fatalf("accepted private reference via %s", target)
		}
	}
	if !ValidOverrides("en", nil, map[string]string{"auth.signIn": "{@app.name}"}) {
		t.Fatal("rejected public reference")
	}
}
