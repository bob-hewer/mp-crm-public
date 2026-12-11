package schema

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"mpcrm/internal/core/metadata"
)

func TestPublishPreparesCanonicalSchemaAndChecksChangesAtExecution(t *testing.T) {
	c := loadCatalog(t, payment)
	var calls int
	failure := errors.New("migration failed")
	apply := func(ctx context.Context, p Publication) (string, error) {
		calls++
		if p.Expected != "observed" || p.Model.Tables[ObjectTable("Payment")] == nil {
			t.Fatalf("wrong model or expected receipt: %v", p.Expected)
		}
		want, _ := json.Marshal(c.Definitions())
		if string(want) != string(p.Definition) {
			t.Fatal("wrong canonical definition")
		}
		if err := p.CheckTransition(p.Definition, p.Definition); err != nil {
			t.Fatal(err)
		}
		if err := p.CheckTransition([]byte(`{"unknown":true}`), p.Definition); err == nil || errors.Is(err, metadata.ErrInvalidChange) {
			t.Fatalf("corrupt prior receipt reported as candidate error: %v", err)
		}
		return "", failure
	}
	if err := Publish(t.Context(), nil, "observed", apply); !errors.Is(err, metadata.ErrInvalidChange) || calls != 0 {
		t.Fatal("missing catalog submitted for migration", err, calls)
	}
	if err := Publish(t.Context(), c, "observed", apply); !errors.Is(err, failure) || calls != 1 {
		t.Fatal("executor failure lost", err, calls)
	}
}

func TestPublishRequiresExecutorToConfirmSubmittedDigest(t *testing.T) {
	c := loadCatalog(t, payment)
	for _, confirmed := range []string{"another receipt", c.Digest()} {
		err := Publish(t.Context(), c, "", func(context.Context, Publication) (string, error) { return confirmed, nil })
		if (err == nil) != (confirmed == c.Digest()) {
			t.Fatalf("confirmed %s returned %v", confirmed, err)
		}
	}
}
