package web

import (
	"encoding/json"
	"testing"
)

func TestLiveSnapshotWithoutUpgrade(t *testing.T) {
	router := NewRouter(origin, Providers{Live: new(liveCardProbe), Sessions: new(testIAM)})
	const card = `{"object":"Order","id":"32fa9069-fa38-4c54-8813-107b6a7148da","query":{"fields":["name"]}}`
	for _, tc := range []struct {
		csrf, body string
		status     int
	}{
		{"", card, 403},
		{"session-csrf", card, 200},
		{"session-csrf", `{"object":"Order","query":{"fields":[],"limit":10,"offset":30}}`, 200},
		{"session-csrf", `{"object":"Order"}`, 400},
		{"session-csrf", `{"object":"Order","query":{"fields":[]},"after":5}`, 400},
		{"session-csrf", `{"object":"Order","query":{"fields":[]},"csrfToken":"bogus"}`, 400},
		{"session-csrf", `{"object":"Order","query":{"fields":[],"offset":1,"cursor":"bad"}}`, 400},
	} {
		w := call(router, "POST", "/live/snapshot", tc.body, "Origin", origin, "Cookie", router.cookie(sessionCookie, "signed-in").String(), "Content-Type", "application/json", "X-CSRF-Token", tc.csrf)
		if w.Code != tc.status {
			t.Fatal(tc.body, w.Code, w.Body.String())
		}
		if w.Code == 200 {
			var frame liveFrame
			if err := json.Unmarshal(w.Body.Bytes(), &frame); err != nil || frame.Type != "ready" || frame.Selection != 1 || frame.Cursor != 7 || frame.Page == nil || frame.Page.Order == nil || len(frame.Page.Items) != 1 {
				t.Fatal(w.Body.String(), err)
			}
		}
	}
}
