package metadata

import (
	"strings"
	"testing"

	"mpcrm/internal/core/expressions/formula"
	"mpcrm/resources"
)

func TestNumeratorTagIsPrivateAndValidated(t *testing.T) {
	const definition = `{"fields":{"qty":{"type":"integer"},"code":{"type":"expression","settings":{"expressionTemplate":{
		"source":"Order {serial} {{ {qty} + {serial} }}","tags":[{"id":"serial","kind":"number","digits":8}],"start":0
	}}}}}`
	load := func(source string) (*Catalog, error) {
		return Load(resources.Factory(), sourceFiles(map[string]string{"definition/objects/Invoice.json": source}))
	}
	c, err := load(definition)
	if err != nil {
		t.Fatal(err)
	}
	calc, ok := c.Computation("Invoice", "code")
	if !ok || calc.Numerator != (formula.NumberTag{Tag: "serial", Field: "code", Digits: 8, Start: 0}) || c.VisibleProgram("Invoice", "code") != nil {
		t.Fatal(calc, ok)
	}
	if names := calc.Program.Dependencies; len(names) != 1 || names[0] != "qty" {
		t.Fatal(names)
	}
	if args := calc.Program.Root.Args; args[1].Path != formula.NumberTextInput || args[len(args)-1].Args[1].Path != formula.NumberInput {
		t.Fatal(calc.Program.Root)
	}
	for _, bad := range []string{
		strings.Replace(definition, `"id":"serial"`, `"id":"qty"`, 1),
		strings.Replace(definition, `"id":"serial"`, `"id":"unknown"`, 1),
		strings.Replace(definition, `"digits":8`, `"digits":0`, 1),
		strings.Replace(definition, `"digits":8`, `"digits":20`, 1),
		strings.Replace(definition, `"start":0`, `"start":-1`, 1),
		strings.Replace(definition, `"start":0`, `"start":9007199254740992`, 1),
		strings.Replace(definition, `"tags":[`, `"tags":[{"id":"other","kind":"number"},`, 1),
		strings.Replace(definition, `Order {serial} {{ {qty} + {serial} }}`, `{serial} +`, 1),
		strings.Replace(definition, `Order {serial} {{ {qty} + {serial} }}`, `{qty}`, 1),
	} {
		if _, err := load(bad); err == nil {
			t.Fatalf("invalid generator accepted %s", bad)
		}
	}
}
