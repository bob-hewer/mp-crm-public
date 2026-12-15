package expressions

import (
	"encoding/json"
	"errors"
	"reflect"
	"testing"
	"testing/fstest"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/records"
	"mpcrm/resources"
)

func TestMembershipOperands(t *testing.T) {
	for _, tc := range []struct{ text, raw string }{
		{`rank oneOf [1, 2]`, `{"op":"oneOf","field":"rank","value":[1,2]}`},
		{`tags contains $source.company.region.code`, `{"op":"contains","field":"tags","value":{"source":"company.region.code"}}`},
		{`name notOneOf company.tags`, `{"op":"notOneOf","field":"name","value":{"field":"company.tags"}}`},
	} {
		a, err := Parse(nil, tc.text)
		if err != nil {
			t.Fatal(tc.text, err)
		}
		b, err := Parse(json.RawMessage(tc.raw), "")
		if err != nil || !reflect.DeepEqual(a, b) {
			t.Error(a, b, err)
		}
	}
	for _, s := range []string{"a oneOf [true,]", "a oneOf [,1]", "a oneOf [2 3]", "a oneOf [null]", "a oneOf [a]", "a oneOf [3", "a = [1]", "a oneOf 1", "a contains $source.", "a oneOf $source.a.b.c.d"} {
		if _, err := Parse(nil, s); !errors.Is(err, records.ErrInvalid) {
			t.Errorf("accepted %q", s)
		}
	}
}

func TestEvaluateMembership(t *testing.T) {
	values := map[string]Value{
		"name":                 {Kind: "text", Data: "A"},
		"tags":                 {Kind: "text[]", Data: []string{"A", "b"}},
		"rank":                 {Kind: "integer", Data: int64(1)},
		"active":               {Kind: "boolean", Data: false},
		"amount":               {Kind: "decimal", Data: "1.20"},
		"null":                 {Kind: "integer"},
		"nilList":              {Kind: "integer[]"},
		"hidden":               {Kind: "integer[]", Inaccessible: true},
		"$source.company.tags": {Kind: "text[]", Data: []any{"A"}},
		"$source.company.code": {Kind: "text", Data: "b"},
		"$source.hidden":       {Kind: "text", Inaccessible: true},
	}
	resolve := func(path string) (Value, error) {
		v, ok := values[path]
		if !ok {
			return Value{}, records.ErrInvalid
		}
		return v, nil
	}
	for _, tc := range []struct {
		text string
		want Truth
	}{
		{`name oneOf $source.company.tags`, True},
		{`tags contains $source.company.code`, True},
		{`tags notContains $source.hidden`, Unknown},
		{`tags contains "a"`, False},
		{`tags notContains "a"`, True},
		{`tags contains name`, True},
		{`active oneOf [true, false]`, True},
		{`amount oneOf ["1.2"]`, True},
		{`rank oneOf []`, False},
		{`rank notOneOf []`, True},
		{`rank oneOf [0,1]`, True},
		{`rank oneOf nilList`, False},
		{`rank notOneOf hidden`, Unknown},
		{`null notOneOf [1]`, True},
		{`nilList notContains rank`, True},
		{`name = $source.company.code`, False},
	} {
		n, err := Parse(nil, tc.text)
		if err != nil {
			t.Fatal(tc.text, err)
		}
		if got, err := Evaluate(n, resolve); err != nil || got != tc.want {
			t.Error(tc.text, got, tc.want, err)
		}
	}
	for _, s := range []string{`rank oneOf [1,"2"]`, `tags contains rank`, `rank oneOf tags`, `tags oneOf tags`, `active oneOf [0]`, `rank oneOf rank`, `rank notContains rank`} {
		n, err := Parse(nil, s)
		if err != nil {
			t.Fatal(s, err)
		}
		if _, err := Evaluate(n, resolve); !errors.Is(err, records.ErrInvalid) {
			t.Error(s, err)
		}
	}
}

func TestResolveCollection(t *testing.T) {
	c, err := metadata.Load(resources.Factory(), fstest.MapFS{"definition/objects/Note.json": {Data: []byte(`{"fields":{"markers":{"type":"string_array"},"previous":{"type":"relation"},"peers":{"type":"relation_many"}},"relations":{"previous":{"targets":["Note"]},"peers":{"targets":["Note"]}}}`)}})
	if err != nil {
		t.Fatal(err)
	}
	for key, kind := range map[string]string{"markers": "text[]", "previous.peers": "uuid[]", "previous.previous.markers": "text[]"} {
		p, err := ResolveCollection(c, "Note", key)
		if err != nil || p.Kind != kind {
			t.Error(key, p, err)
		}
		if _, err = ResolvePath(c, "Note", key); !errors.Is(err, records.ErrInvalid) {
			t.Error("allowed collection as scalar", key)
		}
	}
	for _, key := range []string{"previous", "name", "peers.markers", "previous.previous.previous.markers", "peersIds", "previous.previous.peers"} {
		if _, err := ResolveCollection(c, "Note", key); !errors.Is(err, records.ErrInvalid) {
			t.Error("allowed", key)
		}
	}
}
