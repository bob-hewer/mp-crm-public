package web

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"mpcrm/internal/core/integrations"
	"mpcrm/internal/iam"
)

type webhookStoreProbe struct {
	integrations.OutboundStore
	item integrations.Subscription
}

func (s *webhookStoreProbe) CreateWebhook(_ context.Context, p iam.Principal, sub integrations.Subscription, digest, sealed []byte) error {
	if p.SubjectID != "account" || len(digest) != 32 || len(sealed) == 0 {
		return iam.ErrInvalidCredential
	}
	s.item = sub
	return nil
}
func (s *webhookStoreProbe) ListWebhooks(_ context.Context, p iam.Principal, keyID string) ([]integrations.Subscription, error) {
	if s.item.KeyID != keyID || p.SubjectID != "account" {
		return nil, iam.ErrInvalidCredential
	}
	return []integrations.Subscription{s.item}, nil
}
func (s *webhookStoreProbe) DeleteWebhook(_ context.Context, p iam.Principal, id string) error {
	if s.item.ID != id || p.SubjectID != "account" {
		return iam.ErrInvalidCredential
	}
	s.item = integrations.Subscription{}
	return nil
}

func TestWebhookBrowserBoundary(t *testing.T) {
	store := new(webhookStoreProbe)
	hooks, err := integrations.NewOutbound(store, make([]byte, 32), nil)
	if err != nil {
		t.Fatal(err)
	}
	h := NewRouter(origin, Providers{Sessions: new(testIAM), Webhooks: hooks})
	const path = "/admin/webhooks"
	const keyID = "52d77332-6194-402c-9e83-0b512ff46741"
	const body = `{"keyId":"` + keyID + `","object":"Invoice","actions":["create"],"endpoint":"https://receiver.example.test/private-path"}`
	headers := []string{"Cookie", h.cookie(sessionCookie, "signed-in").String(), "Origin", origin, "X-CSRF-Token", "session-csrf", "Content-Type", "application/json"}
	if w := call(h, "GET", path, ""); w.Code != 401 {
		t.Fatal(w.Code)
	}
	if w := call(h, "POST", path, body, headers[:4]...); w.Code != 403 {
		t.Fatal(w.Code)
	}
	for _, bad := range []string{strings.Replace(body, "keyId", "KeyId", 1), strings.Replace(body, `"create"`, `"create","create"`, 1),
		strings.Replace(body, `"object":`, `"object":"Other","object":`, 1), strings.Replace(body, "https:", "http:", 1)} {
		if w := call(h, "POST", path, bad, headers...); w.Code != 400 {
			t.Fatal(w.Code)
		}
	}
	w := call(h, "POST", path, body, headers...)
	var issued integrations.IssuedSubscription
	if w.Code != 201 || w.Header().Get("Cache-Control") != "no-store" || json.Unmarshal(w.Body.Bytes(), &issued) != nil ||
		issued.ID == "" || len(issued.Secret) != 43 || strings.Contains(w.Body.String(), "private-path") {
		t.Fatal("failed to issue webhook", w.Code)
	}
	w = call(h, "GET", path+"?keyId="+keyID, "", headers...)
	if w.Code != 200 || !strings.Contains(w.Body.String(), issued.ID) || strings.Contains(w.Body.String(), issued.Secret) || strings.Contains(w.Body.String(), "private-path") {
		t.Fatal("unsafe subscription list", w.Code)
	}
	if w = call(h, "DELETE", path+"/"+issued.ID, "", headers...); w.Code != 204 || store.item.ID != "" {
		t.Fatal(w.Code)
	}
}
