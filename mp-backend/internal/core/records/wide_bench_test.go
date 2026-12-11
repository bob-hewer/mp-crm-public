package records

import (
	"encoding/json"
	"fmt"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

func BenchmarkWideRecord(b *testing.B) {
	for _, width := range []int{10, 100, 500} {
		fields := map[string]any{}
		values := map[string]any{}
		for i := range width {
			k := fmt.Sprintf("n%d", i)
			fields[k] = map[string]string{"type": "integer"}
			values[k] = int64(i)
		}
		doc, err := json.Marshal(map[string]any{"fields": fields})
		if err != nil {
			b.Fatal(err)
		}
		c, err := metadata.Load(resources.Factory(), fstest.MapFS{"definition/objects/Wide.json": {Data: doc}})
		if err != nil {
			b.Fatal(err)
		}
		g, err := NewGraph(c, "Wide", Row{ID: firstID, Version: 1, Values: values})
		if err != nil {
			b.Fatal(err)
		}
		ref := g.Root().Ref()
		decoder := NewCommandDecoder(c)
		patch := map[string]any{"n0": int64(1)}
		b.Run(fmt.Sprintf("Value/%d", width), func(b *testing.B) {
			for b.Loop() {
				if _, ok, err := g.Value(ref, "n0"); !ok || err != nil {
					b.Fatal(err)
				}
			}
		})
		b.Run(fmt.Sprintf("Patch/%d", width), func(b *testing.B) {
			for b.Loop() {
				if _, err := DecodeValuesFor(c, access.Principal{}, ref, patch, false); err != nil {
					b.Fatal(err)
				}
			}
		})
		b.Run(fmt.Sprintf("PreparedPatch/%d", width), func(b *testing.B) {
			for b.Loop() {
				if _, err := decoder.DecodeDraftValues(access.Principal{}, ref, patch, false); err != nil {
					b.Fatal(err)
				}
			}
		})
	}
}
