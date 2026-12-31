package messages

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"strings"
	"testing"
)

func TestShared(t *testing.T) {
	b, err := os.ReadFile("../../../../mp-frontend/resources/message-ref-cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		En, Ru map[string]string
		Cases  []struct {
			Ref       json.RawMessage
			Overrides map[string]string
			En, Ru    string
		}
	}
	if err = json.Unmarshal(b, &fixture); err != nil {
		t.Fatal(err)
	}
	for _, c := range fixture.Cases {
		var ref MessageRef
		err = json.Unmarshal(c.Ref, &ref)
		for locale, want := range map[string]string{"en": c.En, "ru": c.Ru} {
			if err != nil {
				if want != "—" {
					t.Fatal(err)
				}
				continue
			}
			catalog := fixture.En
			if locale == "ru" {
				catalog = fixture.Ru
			}
			got := RenderMessage(ref, Context{Locale: locale, Factory: catalog, Overrides: c.Overrides, Label: func(t TargetRef) string {
				if len(t.Path) > 0 && t.Path[0] == "amount" {
					return "{value}"
				}
				return ""
			}})
			if got != want {
				t.Errorf("%s %s: got %q want %q", locale, c.Ref, got, want)
			}
		}
	}
}

func TestPairUsesOnlyPairConnector(t *testing.T) {
	ctx := Context{Factory: map[string]string{"fields": "{items}", "crm.listPair": " + "}}
	ref := MessageRef{Key: "fields", Params: map[string]any{"items": []any{"A", "B"}}}
	if got := RenderMessage(ref, ctx); got != "A + B" {
		t.Fatal(got)
	}
}

func TestListConnectorCountsTowardsDepth(t *testing.T) {
	ctx := Context{Factory: map[string]string{"text": "{value}", "crm.listPair": " + "}}
	ref := MessageRef{Key: "text", Params: map[string]any{"value": []any{"A", "B"}}}
	for level := 2; level <= 8; level++ {
		ref.Kind = "message"
		ref = MessageRef{Key: "text", Params: map[string]any{"value": ref}}
		want := "A + B"
		if level == 8 {
			want = "—"
		}
		if got := RenderMessage(ref, ctx); got != want {
			t.Errorf("level %d: got %q want %q", level, got, want)
		}
	}
}

func TestLabelFailureCannotReplaceTheOriginalError(t *testing.T) {
	ctx := Context{
		Factory: map[string]string{"at": "At {field}"},
		Label:   func(TargetRef) string { panic("caption unavailable") },
	}
	target := TargetRef{Scope: "record", Path: []string{"amount"}}
	ref := MessageRef{Key: "at", Params: map[string]any{"field": LabelRef{Kind: "label", Target: target}}}
	if got := RenderMessage(ref, ctx); got != "—" {
		t.Fatal(got)
	}
}

func TestRequiredArgumentsCountOnce(t *testing.T) {
	factory := map[string]string{"text": "{x}"}
	ref := MessageRef{Key: "text", Params: map[string]any{"x": "a"}}
	for _, tc := range []struct {
		count           int
		problem, result string
	}{{254, "", strings.Repeat("a", 254)}, {255, "limit", "—"}} {
		overrides := map[string]string{"text": strings.Repeat("{x}", tc.count)}
		if got := ValidateCatalog(factory, overrides)["text"]; got != tc.problem {
			t.Errorf("%d tokens: %q", tc.count, got)
		}
		if got := RenderMessage(ref, Context{Factory: factory, Overrides: overrides}); got != tc.result {
			t.Errorf("%d tokens: %q", tc.count, got)
		}
	}
	var text strings.Builder
	for i := range 33 {
		fmt.Fprintf(&text, "{x%d}", i)
	}
	if ValidateCatalog(map[string]string{"text": text.String()}, nil)["text"] != "limit" {
		t.Fatal("accepted a catalog entry requiring more than 32 arguments")
	}
}

func TestValidateCatalog(t *testing.T) {
	factory := map[string]string{"loop": "hello", "other": "text", "max": "{value}", "at": "{field}: {reason}", "subject": "ok", "count": "{n}"}
	if len(ValidateCatalog(factory, map[string]string{"at": "{reason} {field}"})) != 0 {
		t.Fatal("cannot reorder")
	}
	edits := map[string]string{"loop": "{@other}", "other": "{@loop}", "max": "{amount}", "at": "{reason}", "subject": "{@missing}", "count": "{n|one|two}"}
	got := ValidateCatalog(factory, edits)
	for key, code := range map[string]string{"loop": "cycle", "other": "cycle", "max": "parameters", "at": "parameters", "subject": "reference", "count": "plural"} {
		if got[key] != code {
			t.Errorf("%s = %s", key, got[key])
		}
	}
}

func TestLimits(t *testing.T) {
	ctx := Context{Factory: map[string]string{"subject": "Amount", "max": "Maximum {value}."}}
	cycle := MessageRef{Key: "subject", Kind: "message", Params: map[string]any{}}
	cycle.Params["self"] = cycle
	for _, arg := range []any{cycle, math.NaN(), math.Inf(1), map[string]any{"field": "secret"}, make([]any, 33), strings.Repeat("я", 8193)} {
		if got := RenderMessage(MessageRef{Key: "subject", Params: map[string]any{"unused": arg}}, ctx); got != "—" {
			t.Errorf("invalid %T: %s", arg, got)
		}
	}
	params := map[string]any{}
	for i := 0; i < 33; i++ {
		params[fmt.Sprintf("key%d", i)] = i
	}
	if got := RenderMessage(MessageRef{Key: "subject", Params: params}, ctx); got != "—" {
		t.Fatal(got)
	}
	large := strings.Repeat("я", 8193)
	for _, args := range []map[string]any{
		{large: ""},
		{"field": LabelRef{Kind: "label", Target: TargetRef{Scope: "record", Path: []string{large}}}},
	} {
		if got := RenderMessage(MessageRef{Key: "subject", Params: args}, ctx); got != "—" {
			t.Errorf("accepted oversized descriptor: %s", got)
		}
	}
	if got := RenderMessage(MessageRef{Key: "max", Params: map[string]any{"value": strings.Repeat("a", 16384)}}, ctx); got != "—" {
		t.Fatal(len(got))
	}
}

func TestPairBudget(t *testing.T) {
	ctx := Context{Factory: map[string]string{"crm.listPair": " and ", "pair": strings.Repeat("{p}", 252)}}
	ref := MessageRef{Key: "pair", Params: map[string]any{"p": []any{"A", "B"}}}
	if got := RenderMessage(ref, ctx); got != strings.Repeat("A and B", 252) {
		t.Fatal(got)
	}
	ctx.Factory["pair"] += "{p}"
	if got := RenderMessage(ref, ctx); got != "—" {
		t.Fatal(got)
	}
}
