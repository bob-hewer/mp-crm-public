package metadata

import (
	"reflect"
	"testing"
)

// InitialGeneralGrants is the promised starting policy on ordinary objects.
// Tests keep this independent of the factory creation template.
func InitialGeneralGrants() map[string]any {
	actions := map[string]any{}
	for _, action := range []string{"create", "read", "update", "delete", "relate", "assign", "read_feed", "comment", "attach"} {
		scope := "all"
		if action == "delete" {
			scope = "own"
		}
		actions[action] = map[string]any{scope: map[string]any{}}
	}
	return actions
}

func ObjectACLBody(t *testing.T, data []byte, revision int) map[string]any {
	t.Helper()
	return sourceBody(t, data, 2, revision)
}

// AssertObjectACL checks the complete General policy and every other explicit role.
func AssertObjectACL(t *testing.T, data []byte, revision int, general, otherRoles map[string]any) {
	t.Helper()
	body := ObjectACLBody(t, data, revision)
	if v, ok := body["$ownerField"]; ok {
		if v != "createdBy" {
			t.Fatalf("unexpected owner field: %v", v)
		}
		delete(body, "$ownerField")
	}
	if got := body["general"]; !reflect.DeepEqual(got, general) {
		t.Fatalf("explicit General policy = %#v, want %#v in %s", got, general, data)
	}
	delete(body, "general")
	if len(body) != len(otherRoles) {
		t.Fatalf("unexpected roles: %#v, want %#v", body, otherRoles)
	}
	for k, v := range otherRoles {
		if !reflect.DeepEqual(body[k], v) {
			t.Fatalf("policy for role %s = %#v, want %#v", k, body[k], v)
		}
	}
}
