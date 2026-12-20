package app

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/workflows"
	"mpcrm/internal/postgres"
)

// Hold the response until both the record write and a separate history read
// complete. Only the fixture transport can route this origin to loopback.
func withOutgoingReceiver(t *testing.T, store *postgres.RecordRepository) (*postgres.RecordRepository, func(recordHTTPFixture)) {
	t.Helper()
	const origin = "https://receiver.example.test"
	type delivery struct {
		id   string
		body workflows.HTTPRecord
	}
	received := make(chan delivery, 1)
	additional := make(chan delivery, 1)
	release := make(chan struct{})
	resume := sync.OnceFunc(func() { close(release) })
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		d := delivery{id: r.Header.Get("Idempotency-Key")}
		if r.Method != "POST" || (r.URL.Path != "/accept" && r.URL.Path != "/unavailable") || !records.ValidID(d.id) || json.NewDecoder(r.Body).Decode(&d.body) != nil {
			t.Error("invalid delivery")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if r.URL.Path == "/unavailable" {
			select {
			case additional <- d:
				w.WriteHeader(http.StatusServiceUnavailable)
			case <-r.Context().Done():
			}
			return
		}
		select {
		case received <- d:
		case <-r.Context().Done():
			return
		}
		select {
		case <-release:
			w.WriteHeader(http.StatusAccepted)
		case <-r.Context().Done():
		}
	}))
	t.Cleanup(server.Close)
	var key [32]byte
	rand.Read(key[:])
	hooks, err := integrations.NewOutbound(store, key[:], nil)
	if err != nil {
		t.Fatal(err)
	}
	send := func(ctx context.Context, id string, p workflows.HTTPPayload) (workflows.HTTPResponse, error) {
		if p.URL != origin+"/accept" && p.URL != origin+"/unavailable" {
			t.Error("unexpected destination")
			return workflows.HTTPResponse{}, records.ErrInvalid
		}
		req, err := http.NewRequestWithContext(ctx, p.Method, server.URL+p.URL[len(origin):], bytes.NewReader(p.Body))
		if err != nil {
			return workflows.HTTPResponse{}, err
		}
		req.Header.Set("Idempotency-Key", id)
		res, err := server.Client().Do(req)
		if err != nil {
			return workflows.HTTPResponse{}, err
		}
		res.Body.Close()
		return workflows.HTTPResponse{Status: res.StatusCode}, nil
	}
	store = store.WithOutgoingRules(hooks).WithWorkflowRequests(integrations.WorkflowRequests{Origins: integrations.WorkflowOrigins{origin}, Send: send})
	return store, func(admin recordHTTPFixture) {
		t.Helper()
		defer resume()
		type object = map[string]any
		const root = "/api/web/admin/outgoing"
		var rule struct {
			ID       string
			Revision int64
		}
		admin.call("POST", root, object{
			"label": "Post on create", "active": true, "object": "JobSample", "scope": "record", "trigger": object{"events": []string{"create"}},
			"additional": object{"active": true, "origin": origin, "url": object{"literal": "/unavailable"}},
			"http":       object{"origin": origin, "method": "POST", "url": object{"literal": "/accept"}, "bodyMode": "fields", "bodyFields": []string{"name"}},
		}, 201, &rule)
		var row records.Row
		admin.call("POST", admin.recordsPath("JobSample"), object{"values": object{"name": "Invoice", "memo": "unselected"}}, 201, &row)
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		var d delivery
		select {
		case d = <-received:
			if d.body.ID != row.ID || len(d.body.Data) != 1 || d.body.Data["name"] != "Invoice" {
				t.Fatal("unexpected record projection")
			}
		case <-ctx.Done():
			t.Fatal("outgoing delivery missing")
		}
		path := root + "/" + rule.ID
		var other delivery
		select {
		case other = <-additional:
			if other.id == d.id || other.body.ID != row.ID || other.body.Data["name"] != "Invoice" {
				t.Fatal("wrong additional delivery")
			}
		case <-ctx.Done():
			t.Fatal("one slow recipient blocked the other")
		}
		history := func() (primary, secondary integrations.Delivery) {
			t.Helper()
			var response struct{ Items []integrations.Delivery }
			admin.call("GET", path+"/history", nil, 200, &response)
			if len(response.Items) != 2 {
				t.Fatal("expected both deliveries in history")
			}
			for _, item := range response.Items {
				switch item.Destination {
				case "primary":
					primary = item
				case "additional":
					secondary = item
				}
			}
			if primary.ID != d.id || secondary.ID != other.id {
				t.Fatal("history does not match the requests")
			}
			return
		}
		for {
			primary, secondary := history()
			if secondary.State == "failed" && secondary.Status == http.StatusServiceUnavailable {
				if primary.State == "delivered" && primary.Status == http.StatusAccepted {
					break
				}
				if primary.State != "running" {
					t.Fatal("failed receiver changed pending delivery")
				}
				resume()
			}
			select {
			case <-ctx.Done():
				t.Fatal("unexpected delivery states", primary.State, secondary.State)
			case <-time.After(20 * time.Millisecond):
			}
		}
		admin.call("DELETE", path, object{"revision": rule.Revision}, 204, nil)
	}
}
