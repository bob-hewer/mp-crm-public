package web

import (
	"context"
	"testing"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type shareViewStore struct {
	records.Repository
	records.ViewRepository
	calls int
}

const shareSource = "1ab06314-d3ef-4aa3-9068-8b25a055bc93"
const shareRecipient = "c50ebb85-af8a-4032-95e3-7d50020fa9e0"

func (s *shareViewStore) ShareView(_ context.Context, p iam.Principal, object, id string, version int64, recipient string) error {
	s.calls++
	if p.SubjectID != "account" || p.KeyID != "" || object != "Deal" || id != shareSource || recipient != shareRecipient {
		return records.ErrInvalid
	}
	if version != 2 {
		return records.ErrVersionConflict
	}
	return nil
}

func TestShareSavedViewBrowser(t *testing.T) {
	store := new(shareViewStore)
	rt := NewRouter(origin, Providers{Sessions: new(testIAM), RecordAPI: &recordhttp.Handler{Repository: store}})
	cookie := rt.cookie(sessionCookie, "signed-in").Name + "=signed-in"
	const path = "/records/Deal/views/" + shareSource + "/share"
	const body = `{"version":2,"recipientId":"` + shareRecipient + `"}`
	request := func(method, url, data, csrf string, want int, extra ...string) {
		t.Helper()
		headers := []string{"Origin", origin, "Cookie", cookie, "X-CSRF-Token", csrf, "Content-Type", "application/json"}
		w := call(rt, method, url, data, append(headers, extra...)...)
		if w.Code != want || want == 204 && w.Body.Len() != 0 {
			t.Fatalf("%s %s %s: got %d %q, want %d", method, url, data, w.Code, w.Body.String(), want)
		}
	}
	request("POST", path, body, "session-csrf", 204)
	request("POST", path, body, "bad", 403)
	request("PUT", path, body, "session-csrf", 405)
	request("POST", path+"?copy=true", body, "session-csrf", 400)
	request("POST", path, body, "session-csrf", 400, "Idempotency-Key", "unused")
	request("POST", path, `{"version":1,"recipientId":"`+shareRecipient+`"}`, "session-csrf", 409)
	for _, invalid := range []string{
		`{}`, `{"version":1}`, `{"version":1,"recipientId":"bad"}`,
		`{"recipientId":"` + shareRecipient + `"}`, `{"version":0,"recipientId":"` + shareRecipient + `"}`,
		`{"version":2,"recipientId":"` + shareRecipient + `","name":"override"}`,
		`{"version":2,"recipientId":"` + shareRecipient + `","version":2}`,
	} {
		request("POST", path, invalid, "session-csrf", 400)
	}
	if store.calls != 2 {
		t.Fatalf("unexpected repository calls: %d", store.calls)
	}
}
