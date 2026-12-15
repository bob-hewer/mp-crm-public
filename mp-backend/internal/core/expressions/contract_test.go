package expressions

import (
	"bytes"
	"encoding/json"
	"os"
	"testing"

	"mpcrm/internal/core/records"
)

// Keep the examples reusable by the browser without importing Go code.
func TestFilterContract(t *testing.T) {
	var examples struct {
		Inputs map[string]Value
		Cases  []struct {
			Filter   json.RawMessage
			Expected string
		}
	}
	data, err := os.ReadFile("testdata/filter-cases.json")
	if err != nil {
		t.Fatal(err)
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	dec.UseNumber()
	if err := dec.Decode(&examples); err != nil || len(examples.Cases) == 0 {
		t.Fatal("invalid contract", err)
	}
	resolve := func(path string) (Value, error) {
		v, ok := examples.Inputs[path]
		if !ok {
			return Value{}, records.ErrInvalid
		}
		return v, nil
	}
	for _, tc := range examples.Cases {
		n, err := Parse(tc.Filter, "")
		if err != nil {
			t.Fatalf("%s: %v", tc.Filter, err)
		}
		got, err := Evaluate(n, resolve)
		want, ok := map[string]Truth{"true": True, "false": False, "unknown": Unknown}[tc.Expected]
		if !ok || err != nil || got != want {
			t.Errorf("%s: got %v, %v, want %s", tc.Filter, got, err, tc.Expected)
		}
	}
}
