package v1

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type apiQueryStore struct {
	records.Repository
	records.QueryRepository
	actor iam.Principal
}

func (s *apiQueryStore) Query(_ context.Context, p iam.Principal, object string, q records.Query) (records.QueryPage, error) {
	s.actor = p
	if object != "Invoice" || !q.CountOnly {
		return records.QueryPage{}, records.ErrInvalid
	}
	total := int64(7)
	return records.QueryPage{Items: []records.Row{}, Total: &total}, nil
}

func TestQueryUsesBearerAndJSONByDefault(t *testing.T) {
	store := new(apiQueryStore)
	rt := NewRecordRouter(keyDecision(iam.Principal{SubjectID: "owner", KeyID: "key"}, nil), &recordhttp.Handler{Repository: store})
	const path = "/records/Invoice/query"
	if w := call(t, rt, "POST", path); w.Code != 401 || store.actor.SubjectID != "" {
		t.Fatal(w.Code, w.Body.String())
	}
	r := httptest.NewRequest("POST", path, strings.NewReader(`{"countOnly":true}`))
	r.Header.Set("Authorization", "Bearer valid")
	r.Header.Set("Content-Type", "application/json")
	w := httptest.NewRecorder()
	rt.ServeHTTP(w, r)
	var page records.QueryPage
	if w.Code != 200 || store.actor.KeyID != "key" || store.actor.SubjectID != "owner" || json.Unmarshal(w.Body.Bytes(), &page) != nil || page.Total == nil || *page.Total != 7 {
		t.Fatal(w.Code, w.Body.String(), store.actor)
	}
}

func TestExpressionFunctionsRequireReadScope(t *testing.T) {
	const path = "/expressions/functions"
	router := func(scope string) http.Handler {
		return NewRecordRouter(keyDecision(iam.Principal{SubjectID: "owner", KeyID: "key", KeyScopes: []string{scope}}, nil), new(recordhttp.Handler))
	}
	h := router(iam.RecordReadScope)
	if w := call(t, h, "GET", path); w.Code != 401 || w.Header().Get("WWW-Authenticate") != "Bearer" {
		t.Fatal(w.Code, w.Body.String())
	}
	if w := call(t, h, "POST", path, "Bearer valid"); w.Code != 405 || w.Header().Get("Allow") != "GET" {
		t.Fatal(w.Code, w.Header())
	}
	if w := call(t, router(iam.RecordWriteScope), "GET", path, "Bearer valid"); w.Code != 403 {
		t.Fatal(w.Code, w.Body.String())
	}
	w := call(t, h, "GET", path, "Bearer valid")
	var catalog struct{ Functions []map[string]any }
	if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" || json.Unmarshal(w.Body.Bytes(), &catalog) != nil {
		t.Fatal(w.Code, w.Body.String())
	}
	expected := map[string]bool{
		"DURATION": true, "JOIN": true, "FIRST": true, "LAST": true,
		"TODAY": true, "NOW": true, "DATE_DIFF": true,
		"DATE_ADD": true, "DATE_SUBTRACT": true,
		"ANY": true, "ALL": true, "POWER": true, "MOD": true,
		"AND": true, "OR": true, "LEFT": true, "RIGHT": true,
		"SUBSTRING": true, "CONCAT": true, "CONTAINS": true,
		"REPLACE": true, "TRIM": true, "LENGTH": true,
		"IS_EMPTY": true, "IS_NULL": true, "NOT": true,
		"CEIL": true, "FLOOR": true, "ABS": true, "AVG": true,
		"COUNT": true, "COUNT_DISTINCT": true, "COUNTBLANK": true,
		"IF": true, "MAX": true, "MIN": true, "ROUND": true,
		"SAME_CURRENCY": true, "SUM": true,
	}
	for _, fn := range catalog.Functions {
		name, _ := fn["name"].(string)
		args, _ := fn["arguments"].([]any)
		size := 6
		if name == "IF" {
			size += 2
			kinds, ok := fn["resultByKind"].(map[string]any)
			if !ok || len(args) != 3 || fn["resultArgument"] != float64(2) || kinds["boolean"] != "boolean" || kinds["text"] != "text" || fn["result"] != "decimal" {
				t.Fatal(fn)
			}
		}
		if name == "SAME_CURRENCY" && (len(args) != 2 || fn["result"] != "boolean") {
			t.Fatal(fn)
		}
		if name == "FIRST" || name == "LAST" {
			size++
			kinds, ok := fn["resultByKind"].(map[string]any)
			if !ok || len(kinds) != 7 {
				t.Fatal(fn)
			}
		}
		if name == "DURATION" || name == "DATE_DIFF" {
			size++
			if fn["result"] != "integer" || fn["resultHintKey"] != "expression."+name+".result" {
				t.Fatal(fn)
			}
		}
		if name == "DATE_ADD" || name == "DATE_SUBTRACT" {
			size++
			kinds, ok := fn["resultByKind"].(map[string]any)
			if !ok || len(kinds) != 2 || kinds["date"] != "date" || kinds["datetime"] != "datetime" {
				t.Fatal(fn)
			}
		}
		if name == "MIN" || name == "MAX" {
			size++
			kinds, ok := fn["resultByKind"].(map[string]any)
			if !ok || len(kinds) != 4 || kinds["date"] != "date" || kinds["datetime"] != "datetime" || kinds["date[]"] != "date" || kinds["datetime[]"] != "datetime" {
				t.Fatal(fn)
			}
		}
		if !expected[name] || len(fn) != size || fn["result"] == nil || fn["example"] == nil || fn["empty"] == nil || fn["executors"] == nil {
			t.Fatal(fn)
		}
		for _, item := range args {
			arg, _ := item.(map[string]any)
			if arg["hintKey"] == nil || arg["name"] == nil || arg["kinds"] == nil || arg["required"] == nil || arg["variadic"] == nil {
				t.Fatal(arg)
			}
		}
		if empty, ok := map[string]string{"ANY": "false", "ALL": "true", "IS_NULL": "true", "IS_EMPTY": "true", "JOIN": "empty", "CONCAT": "empty", "NOW": "clock", "TODAY": "clock"}[name]; ok && fn["empty"] != empty {
			t.Errorf("%s empty policy = %v, want %s", name, fn["empty"], empty)
		}
		if name == "POWER" {
			exponent := args[1].(map[string]any)
			if exponent["minimum"] != float64(0) || exponent["maximum"] != float64(100) || exponent["wholeValue"] != true {
				t.Errorf("exponent %v", exponent)
			}
		}
		if name == "ROUND" {
			if len(args) != 2 {
				t.Fatal(args)
			}
			places := args[1].(map[string]any)
			if places["required"] != false || places["variadic"] != false || places["minimum"] != float64(0) || places["maximum"] != float64(24) || places["hintKey"] != "expression.ROUND.places" {
				t.Fatal(places)
			}
		}
		delete(expected, name)
	}
	if len(expected) != 0 {
		t.Fatal(expected)
	}
}
