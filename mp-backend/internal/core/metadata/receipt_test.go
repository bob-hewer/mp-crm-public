package metadata_test

import (
	"encoding/json"
	"strings"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/resources"
)

func nestedValue(depth int) string {
	return strings.Repeat("[", depth) + "42" + strings.Repeat("]", depth)
}

func verifyReceiptRoundTrip(t *testing.T, c *metadata.Catalog) {
	t.Helper()
	raw, err := json.Marshal(c.Definitions())
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := metadata.DecodeDefinitions(raw)
	if err != nil {
		t.Fatalf("cannot replay an accepted catalog: %v", err)
	}
	replayed, err := metadata.Compile(decoded)
	if err != nil {
		t.Fatal(err)
	}
	if replayed.Digest() != c.Digest() {
		t.Fatal("receipt did not preserve the accepted revision")
	}
}

func TestReceiptRoundTripsAtInputDepthLimit(t *testing.T) {
	source := func(depth int) fstest.MapFS {
		return fstest.MapFS{"definition/objects/Invoice.json": {Data: []byte(`{"settings":{"display":` + nestedValue(depth) + `}}`)}}
	}
	// Two object levels plus the nested value reach the source document limit.
	c, err := metadata.Load(resources.Factory(), source(30))
	if err != nil {
		t.Fatal(err)
	}
	verifyReceiptRoundTrip(t, c)
	if _, err := metadata.Load(resources.Factory(), source(31)); err == nil {
		t.Fatal("accepted oversized source nesting")
	}
	// A typed caller supplies an individual raw setting; its full depth budget
	// remains available before the enclosing Definitions is serialized.
	d := c.Definitions()
	d.Objects["Invoice"].Settings["display"] = json.RawMessage(nestedValue(32))
	c, err = metadata.Compile(d)
	if err != nil {
		t.Fatal(err)
	}
	verifyReceiptRoundTrip(t, c)
}

func TestReceiptStillRejectsExcessiveDepth(t *testing.T) {
	raw := []byte(`{"objects":{"Invoice":{"settings":{"display":` + nestedValue(64) + `}}}}`)
	if _, err := metadata.DecodeDefinitions(raw); err == nil {
		t.Fatal("accepted oversized receipt nesting")
	}
}
