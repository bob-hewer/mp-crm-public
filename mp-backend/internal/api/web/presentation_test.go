package web

import (
	"context"
	"testing"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/presentation"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type presentationStore struct {
	records.Repository
	calls        int
	chartMembers *presentation.Membership
}

func (s *presentationStore) Kanban(_ context.Context, p iam.Principal, b presentation.Board) (presentation.BoardPage, error) {
	s.calls++
	if p.SubjectID != "account" || p.KeyID != "" || b.Query.Limit != 2 || len(b.Columns) != 1 || b.Columns[0].Value != "new" {
		return presentation.BoardPage{}, records.ErrInvalid
	}
	return presentation.BoardPage{}, nil
}

func (s *presentationStore) Calendar(_ context.Context, p iam.Principal, c presentation.Calendar) (presentation.CalendarPage, error) {
	s.calls++
	if p.SubjectID != "account" || len(c.Sources) != 1 || c.Sources[0].StartField != "start" || c.TimeZone != "UTC" {
		return presentation.CalendarPage{}, records.ErrInvalid
	}
	if c.Sources[0].Object == "Visit" && (c.Sources[0].DurationField != "seconds" || c.Sources[0].AllDayField != "whole") {
		return presentation.CalendarPage{}, records.ErrInvalid
	}
	return presentation.CalendarPage{}, nil
}

func (s *presentationStore) Analytics(_ context.Context, p iam.Principal, d presentation.Dataset) (presentation.DatasetPage, error) {
	s.calls++
	if m := d.PipelineMetric; m != nil {
		if p.SubjectID != "account" || d.Kind != "chart" || d.RecordID != "f30bf683-20ab-407a-b45d-b220cd9852b7" || m.Operation != "transition_count" || m.Field != "phase" || m.Pipeline != "sales" || m.Stage != "won" || m.From != "2026-03-01T00:00:00Z" {
			return presentation.DatasetPage{}, records.ErrInvalid
		}
		return presentation.DatasetPage{}, nil
	}
	if p.SubjectID != "account" || d.Kind != "chart" || len(d.GroupBy) != 1 || d.GroupBy[0] != "phase" || len(d.Measures) != 1 || d.Measures[0].Op != "count" {
		return presentation.DatasetPage{}, records.ErrInvalid
	}
	s.chartMembers = d.MembersOf
	return presentation.DatasetPage{}, nil
}

func TestPresentationBrowserRoutes(t *testing.T) {
	store := new(presentationStore)
	rt := NewRouter(origin, Providers{Sessions: new(testIAM), RecordAPI: &recordhttp.Handler{Repository: store}})
	cookie := rt.cookie(sessionCookie, "signed-in").Name + "=signed-in"
	request := func(op, body, csrf string, want int) {
		t.Helper()
		path := "/presentation/" + op
		if route, ok := recordhttp.Match(path); !ok || !route.BrowserOnly() {
			t.Fatal("browser route", path)
		}
		w := call(rt, "POST", path, body, "Origin", origin, "Cookie", cookie, "X-CSRF-Token", csrf, "Content-Type", "application/json")
		if w.Code != want {
			t.Fatal(op, w.Code, w.Body.String())
		}
	}
	for op, body := range map[string]string{
		"kanban":    `{"object":"Deal","groupBy":"phase","query":{"fields":[],"limit":2},"columns":[{"value":"new"}]}`,
		"analytics": `{"object":"Deal","kind":"chart","groupBy":["phase"],"measures":[{"op":"count"}]}`,
		"calendar":  `{"from":"2026-03-01","to":"2026-04-01","timeZone":"UTC","sources":[{"object":"Deal","startField":"start"}]}`,
	} {
		request(op, body, "bad", 403)
		request(op, body, "session-csrf", 200)
	}
	request("kanban", `{"object":"Deal","groupBy":"phase","query":{"fields":[],"limit":2,"filter":null},"columns":[{"value":"new"}]}`, "session-csrf", 400)
	request("kanban", `{"object":"Deal","groupBy":"phase","query":{"fields":[],"limit":2,"limit":2},"columns":[{"value":"new"}]}`, "session-csrf", 400)
	request("calendar", `{"from":"2026-03-01","to":"2026-04-01","timeZone":"UTC","sources":[{"object":"Deal","startField":"start","query":{"Filter":{}}}]}`, "session-csrf", 400)
	request("calendar", `{"from":"2026-03-01","to":"2026-04-01","timeZone":"UTC","sources":[{"object":"Visit","startField":"start","durationField":"seconds","allDayField":"whole"}]}`, "session-csrf", 200)
	request("calendar", `{"from":"2026-03-01","to":"2026-04-01","timeZone":"UTC","sources":[{"object":"Deal","startField":"start","durationField":null}]}`, "session-csrf", 400)
	request("analytics", `{"object":"Deal","kind":"metric","measures":[{"op":"sum"}]}`, "session-csrf", 400)
	const membership = `{"object":"Order","id":"f30bf683-20ab-407a-b45d-b220cd9852b7","field":"items","version":1}`
	checkMembers := func(raw string, want int) {
		t.Helper()
		request("kanban", `{"object":"Deal","membersOf":`+raw+`,"groupBy":"phase","query":{"fields":[],"limit":2},"columns":[{"value":"new"}]}`, "session-csrf", want)
		request("calendar", `{"from":"2026-03-01","to":"2026-04-01","timeZone":"UTC","sources":[{"object":"Deal","startField":"start","membersOf":`+raw+`}]}`, "session-csrf", want)
		request("analytics", `{"object":"Deal","kind":"chart","groupBy":["phase"],"measures":[{"op":"count"}],"membersOf":`+raw+`}`, "session-csrf", want)
	}
	checkMembers(membership, 200)
	wantMembers := presentation.Membership{
		Target: presentation.Target{Object: "Order", ID: "f30bf683-20ab-407a-b45d-b220cd9852b7", Version: 1},
		Field:  "items",
	}
	if store.chartMembers == nil || *store.chartMembers != wantMembers {
		t.Fatal("chart lost the related board scope", store.chartMembers)
	}
	for _, invalid := range []string{
		`null`,
		`{"object":"Order","id":"f30bf683-20ab-407a-b45d-b220cd9852b7","field":"items"}`,
		`{"object":"Order","id":"f30bf683-20ab-407a-b45d-b220cd9852b7","field":"items","version":1,"draft":true}`,
		`{"object":"Order","id":"invalid","field":"items","version":1}`,
	} {
		checkMembers(invalid, 400)
		request("analytics", `{"object":"Deal","kind":"metric","membersOf":`+invalid+`,"measures":[{"op":"count"}]}`, "session-csrf", 400)
	}
	request("analytics", `{"object":"Deal","kind":"chart","groupBy":["phase"],"measures":[{"op":"count"}],
		"recordId":"f30bf683-20ab-407a-b45d-b220cd9852b7","membersOf":`+membership+`}`, "session-csrf", 400)
	request("analytics", `{"object":"Deal","kind":"chart","pipelineMetric":{"field":"phase","operation":"transition_count"},
		"membersOf":`+membership+`}`, "session-csrf", 400)
	for _, op := range []string{"kanban/move", "calendar/move"} {
		request(op, "{}", "bad", 403)
		request(op, "{}", "session-csrf", 400)
	}
	request("analytics", `{"object":"Deal","kind":"chart","groupBy":["phase"],"recordId":"f30bf683-20ab-407a-b45d-b220cd9852b7","measures":[{"op":"count"}]}`, "session-csrf", 200)
	for _, invalid := range []string{`null`, `""`, `"bad"`, `0`} {
		request("analytics", `{"object":"Deal","kind":"chart","groupBy":["phase"],"recordId":`+invalid+`,"measures":[{"op":"count"}]}`, "session-csrf", 400)
	}
	request("analytics", `{"object":"Deal","kind":"chart","recordId":"f30bf683-20ab-407a-b45d-b220cd9852b7","pipelineMetric":{"field":"phase","pipeline":"sales","stage":"won","operation":"transition_count","from":"2026-03-01T00:00:00Z"}}`, "session-csrf", 200)
	for _, invalid := range []string{`null`, `{}`, `{"field":"phase","operation":"count"}`, `{"field":"phase","operation":"transition_count","stage":null}`, `{"field":"phase","operation":"transition_count","groupByStage":true}`} {
		request("analytics", `{"object":"Deal","kind":"chart","pipelineMetric":`+invalid+`}`, "session-csrf", 400)
	}
	if store.calls != 9 {
		t.Fatal("unexpected repository calls", store.calls)
	}
}
