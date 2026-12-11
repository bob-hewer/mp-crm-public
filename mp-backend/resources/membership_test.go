package resources_test

import (
	"slices"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/schema"
	"mpcrm/resources"
)

func TestFactoryMembershipRelationsShareStorageAndAreProtected(t *testing.T) {
	c, err := metadata.Load(resources.Factory(), nil)
	if err != nil {
		t.Fatal(err)
	}
	storage, err := schema.Project(c)
	if err != nil {
		t.Fatal(err)
	}
	for _, spec := range []struct{ owner, field, target, inverse string }{
		{"Role", "users", "User", "roles"},
		{"Group", "users", "User", "groups"},
		{"Group", "roles", "Role", "groups"},
	} {
		t.Run(spec.owner+"."+spec.field, func(t *testing.T) {
			fwd, ok := c.RelationBinding(spec.owner, spec.field)
			if !ok || fwd.Reversed || fwd.OwnerCardinality != "many" || fwd.TargetObject != spec.target || fwd.InverseField != spec.inverse {
				t.Fatalf("invalid owning field %+v", fwd)
			}
			rev, ok := c.RelationBinding(spec.target, spec.inverse)
			if !ok || !rev.Reversed || rev.OwnerCardinality != "many" || rev.OwnerObject != spec.owner || rev.OwnerField != spec.field {
				t.Fatalf("invalid inverse field %+v", rev)
			}
			edge := storage.References[schema.RelationTable(spec.owner, spec.field)]
			if edge["source_id"] != schema.ObjectTable(spec.owner) || edge["target_id"] != schema.ObjectTable(spec.target) || storage.Tables[schema.RelationTable(spec.target, spec.inverse)] != nil {
				t.Fatal("expected a single edge table with typed foreign keys", edge)
			}
			instance := fstest.MapFS{"definition/objects/" + spec.owner + ".json": {Data: []byte(`{"relations":{"` + spec.field + `":{"targets":["Ticket"]}}}`)}}
			candidate, err := metadata.Load(resources.Factory(), instance)
			if err != nil {
				t.Fatal(err)
			}
			got, ok := candidate.RelationBinding(spec.owner, spec.field)
			if !ok || got != fwd {
				t.Fatalf("membership relation changed: %+v", got)
			}
		})
	}
	for _, object := range []string{"Role", "Group"} {
		if a := c.ObjectAccess(object); !a.Visible || a.Open || !slices.Contains(c.RelationTargetCandidates(), object) {
			t.Errorf("%s must be a protected, selectable relation target", object)
		}
	}
}
