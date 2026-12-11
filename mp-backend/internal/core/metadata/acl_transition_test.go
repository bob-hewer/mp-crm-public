package metadata

import (
	"io/fs"
	"testing"
	"testing/fstest"
)

func TestDefinitionSavePreservesPublishedACL(t *testing.T) {
	factory := aclFactoryFiles(t)
	load := func(f fs.FS, files map[string]string) *Catalog {
		t.Helper()
		c, err := Load(f, sourceFiles(files))
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	const obj = "definition/objects/Proposal.json"
	invoice := ObjectACLPath("Invoice")
	const grant = `{"grants":{"` + roleKey + `/read/all":{}}}`
	prior := load(factory, nil)
	for _, tc := range []struct {
		name  string
		files map[string]string
		want  bool
	}{
		{"new object inherits", map[string]string{obj: `{}`}, true},
		{"redundant existing factory grant", map[string]string{invoice: grant}, true},
		{"changed existing grants", map[string]string{invoice: `{"grants":{"` + readKey + `":null}}`}, false},
		{"changed existing attribute rule", map[string]string{invoice: `{"grants":{"` + readKey + `":{"attributeAccess":{"amountCurrency":true}}}}`}, false},
		{"custom grants on new object", map[string]string{obj: `{}`, ObjectACLPath("Proposal"): grant}, false},
		{"existing action changed", map[string]string{"acl/admin/storage.json": `{"grants":{"` + roleKey + `/update":{}}}`}, false},
		{"file grants changed", map[string]string{"acl/files/logs.json": `{"grants":{"` + roleKey + `/read":{}}}`}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := load(factory, tc.files).HasSameACLOverrides(prior); got != tc.want {
				t.Errorf("same policies=%t, want %t", got, tc.want)
			}
		})
	}
	withObject := load(factory, map[string]string{obj: `{}`})
	if prior.HasSameACLOverrides(withObject) {
		t.Fatal("removed object policies")
	}
	changed := aclFactoryFiles(t)
	changed[ObjectACLPath("Proposal")] = &fstest.MapFile{Data: []byte(grant)}
	if load(changed, map[string]string{obj: `{}`}).HasSameACLOverrides(prior) {
		t.Fatal("candidate's factory granted additional rights on new object")
	}
	// An installation without default grants must still be able to create
	// an object. Presence of an empty factory file does not create access.
	empty := aclFactoryFiles(t)
	delete(empty, GeneralRoleTemplatePath)
	empty[defaultACLPath] = &fstest.MapFile{Data: []byte(`{}`)}
	if !load(empty, map[string]string{obj: `{}`}).HasSameACLOverrides(load(empty, nil)) {
		t.Fatal("new object with no inherited grants")
	}
	if load(empty, nil).HasSameACLOverrides(prior) {
		t.Fatal("factory template changed during definition save")
	}
	if prior.HasSameACLOverrides(nil) {
		t.Fatal("missing prior publication")
	}
	receipt, err := Compile(prior.Definitions())
	if err != nil {
		t.Fatal(err)
	}
	if receipt.HasSameACLOverrides(prior) || receipt.HasSameACLOverrides(receipt) {
		t.Fatal("schema receipt does not contain ACLs")
	}
}
