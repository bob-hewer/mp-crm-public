package expressions

import (
	"mpcrm/internal/core/records"
	"testing"
	"time"
)

func TestEnvironmentInputs(t *testing.T) {
	id := records.NewID()
	env := Environment{Actor: id, Now: time.Date(2026, 1, 1, 22, 10, 0, 0, time.UTC)}
	load := func(key string) (Value, error) {
		switch key {
		case "owner":
			return Value{Kind: "relation", Data: []string{id}}, nil
		case "day":
			return Value{Kind: "date", Data: "2026-01-02"}, nil
		case "at":
			return Value{Kind: "datetime", Data: "2026-01-01T22:10:00Z"}, nil
		}
		return Value{}, records.ErrInvalid
	}
	tree, err := Parse([]byte(`{"op":"and","args":[{"field":"owner","op":"has","value":{"context":"actor"}},{"field":"day","op":"eq","value":{"context":"today","timeZone":"Europe/Moscow"}},{"field":"at","op":"eq","value":{"context":"now"}}]}`), "")
	if err != nil {
		t.Fatal(err)
	}
	if !tree.UsesClock() {
		t.Fatal("missed a clock parameter in a conjunction")
	}
	if v, err := env.Evaluate(tree, load); err != nil || v != True {
		t.Fatal(v, err)
	}
	if _, err := Evaluate(tree, load); err == nil {
		t.Fatal("missing actor")
	}
	other := env
	other.Actor = records.NewID()
	if v, err := other.Evaluate(tree, load); err != nil || v != False {
		t.Fatal(v, err)
	}
	for text, clock := range map[string]bool{"day > $context.today": true, "at = $context.now": true, "owner has $context.actor": false} {
		n, err := Parse(nil, text)
		if err != nil {
			t.Fatal(text, err)
		}
		if n.UsesClock() != clock {
			t.Errorf("%s: expected clock dependency %v", text, clock)
		}
		if v, err := env.Evaluate(n, load); err != nil || v != True {
			t.Fatal(text, v, err)
		}
	}
	for _, raw := range []string{`{"context":"actor","field":"x"}`, `{"context":"today","timeZone":"Local"}`, `{"context":"today","timeZone":"No/Such"}`, `{"context":"unknown"}`, `{"context":"actor"}`} {
		n, err := Parse([]byte(`{"op":"eq","field":"day","value":`+raw+`}`), "")
		if err == nil {
			_, err = env.Evaluate(n, load)
		}
		if err == nil {
			t.Errorf("accepted %s", raw)
		}
	}
}
