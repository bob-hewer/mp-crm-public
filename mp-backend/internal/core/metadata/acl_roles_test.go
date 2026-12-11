package metadata

import "testing"

func TestRecordACLSelectsOnlyAssignedRolesAndKeepsCatalogImmutable(t *testing.T) {
	c, err := Load(aclFactoryFiles(t), nil)
	if err != nil {
		t.Fatal(err)
	}
	selected, ok := c.RecordACL("Invoice", map[string]bool{roleKey: true})
	if !ok || len(selected.Grants) != 2 || selected.Grants[1].RoleID != roleKey || selected.OwnerField != "createdBy" {
		t.Fatal(selected)
	}
	selected.Grants[1].FieldAccess["name"] = AccessAll
	again, _ := c.RecordACL("Invoice", map[string]bool{roleKey: true})
	if again.Grants[1].FieldAccess["name"] != AccessNone {
		t.Fatal("actor changed catalog grant")
	}
	none, _ := c.RecordACL("Invoice", nil)
	if len(none.Grants) != 0 {
		t.Fatal(none)
	}
}
