package expressions

import (
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

func TestCompileFieldRules(t *testing.T) {
	for _, tc := range []struct {
		settings string
		valid    bool
	}{
		{`"rules":{"required":[{"op":"and","args":[{"field":"name","op":"isNull"},{"field":"qty","op":"eq","value":0}]}]}`, true},
		{`"rules":{"required":[{"field":"parentType","op":"oneOf","value":["Note","User"]}]}`, true},
		{`"rules":{"required":[{"field":"parentType","op":"eq","value":"Role"}]}`, false},
		{`"rules":{"required":[{"field":"parentType","op":"oneOf","value":["User","Bad"]}]}`, false},
		{`"rules":{"required":[{"field":"absent","op":"eq","value":0}]}`, false},
		{`"rules":{"visible":[{"field":"qty","op":"eq","value":"bad"}]}`, false},
		{`"rules":{"visible":[{"field":"qty","op":"gt","value":{"source":"qty"}}]}`, false},
		{`"rules":{"visible":[{"expr":"{qty} * 2","op":"gt","value":{"field":"qty"}}]}`, true},
		{`"optionRules":[{"optionKeys":["a","a"],"conditions":[] }]`, false},
		{`"optionRules":[{"optionKeys":["missing"],"conditions":[]}]`, false},
		{`"optionRules":[{"optionKeys":[],"conditions":[]}]`, true},
	} {
		c, err := metadata.Load(resources.Factory(), fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"relations":{"parent":{"targets":["Note","User"]}},"fields":{"parent":{"type":"parent"},"qty":{"type":"integer"},"state":{"type":"enum","settings":{"options":["a","b"],` + tc.settings + `}}}}`)}})
		if err != nil {
			t.Fatal(err)
		}
		_, err = CompileRules(c)
		if tc.valid != (err == nil) {
			t.Fatalf("%s: %v", tc.settings, err)
		}
		if err != nil {
			if _, ok := metadata.ObjectChangeIssue(err); !ok {
				t.Fatalf("unaddressed rule: %v", err)
			}
		}
	}
}
