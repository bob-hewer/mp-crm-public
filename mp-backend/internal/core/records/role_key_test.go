package records

import (
	"errors"
	"strings"
	"testing"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

func TestRoleKeyIsWritableOnlyBeforeFirstSave(t *testing.T) {
	c, err := metadata.Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	actor := access.Principal{SubjectID: NewID()}
	ref := Ref{Object: "Role", ID: NewID()}
	if in, err := DecodeValuesFor(c, actor, ref, map[string]any{"name": "Sales manager", "key": "salesManager"}, true); err != nil || in.Columns["key"] != "salesManager" {
		t.Fatalf("create with key: %v, %v", in, err)
	}
	for _, v := range []any{"otherKey", "salesManager", nil} {
		if _, err := DecodeValuesFor(c, actor, ref, map[string]any{"key": v}, false); !errors.Is(err, ErrForbidden) {
			t.Fatalf("update key to %v: got %v", v, err)
		}
	}
	if _, err := DecodeValuesFor(c, actor, ref, map[string]any{"name": "New label"}, false); err != nil {
		t.Fatal(err)
	}
}

func TestRoleKeyRequiredAndSuitableForACLFiles(t *testing.T) {
	c, err := metadata.Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	actor := access.Principal{SubjectID: NewID()}
	ref := Ref{Object: "Role", ID: NewID()}
	if _, err := DecodeDraftValues(c, actor, ref, map[string]any{"name": "Sales"}, true); err != nil {
		t.Fatal("partial draft rejected", err)
	}
	if _, err := DecodeValuesFor(c, actor, ref, map[string]any{"name": "Sales"}, true); !errors.Is(err, ErrInvalid) {
		t.Error("saved role without key", err)
	}
	for _, key := range []any{nil, "", " ", "Sales", "sales manager", "sales/read", "$actions", "grants", "ownerField", strings.Repeat("a", 129)} {
		if _, err := DecodeDraftValues(c, actor, ref, map[string]any{"key": key}, true); !errors.Is(err, ErrInvalid) {
			t.Errorf("accepted draft role key %v: %v", key, err)
		}
	}
	for _, key := range []string{"salesManager", "sales_manager", "support2", strings.Repeat("a", 128)} {
		if _, err := DecodeDraftValues(c, actor, ref, map[string]any{"key": key}, true); err != nil {
			t.Errorf("valid role key %v: %v", key, err)
		}
	}
}
