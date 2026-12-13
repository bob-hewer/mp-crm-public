package postgres

import (
	"testing"

	"mpcrm/internal/core/records"
	"mpcrm/internal/core/storage"
)

func TestProjectedRelationAvatar(t *testing.T) {
	row := records.Row{
		Avatar: &storage.ImageVariant{ID: "source"},
		RelationAccess: map[string]records.RelationAccess{
			"customer": {Avatar: &storage.ImageVariant{ID: "customer-avatar"}},
			"owner":    {CanOpen: true, Cover: &storage.ImageVariant{ID: "cover"}},
		},
		Values: map[string]any{
			"contacts": []any{
				map[string]any{"canOpen": true, "avatar": map[string]any{"id": "first"}},
				map[string]any{"canOpen": false, "avatar": map[string]any{"id": "second"}},
				map[string]any{"avatar": "untyped"},
			},
		},
	}
	for _, tc := range []struct {
		field, id string
		want      bool
	}{
		{"customer", "customer-avatar", true},
		{"contacts", "first", true},
		{"contacts", "second", true},
		{"contacts", "untyped", false},
		{"owner", "cover", false},
		{"customer", "source", false},
		{"customer", "first", false},
		{"contacts", "customer-avatar", false},
		{"unknown", "customer-avatar", false},
	} {
		if got := projectsRelationAvatar(row, tc.field, tc.id); got != tc.want {
			t.Errorf("projectsRelationAvatar(%q, %q) = %t, want %t", tc.field, tc.id, got, tc.want)
		}
	}
}
