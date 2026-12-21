package app

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"mpcrm/internal/core/integrations"
	"mpcrm/internal/core/metadata"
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
	type example struct{ path, body, id, region string }
	examples := make(chan example, 4)
	received := make(chan delivery, 1)
	additional := make(chan delivery, 1)
	release := make(chan struct{})
	resume := sync.OnceFunc(func() { close(release) })
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		d := delivery{id: r.Header.Get("Idempotency-Key")}
		if strings.HasPrefix(r.URL.Path, "/private-") || r.URL.Path == "/step" {
			body, err := io.ReadAll(r.Body)
			identity := d.id
			if r.URL.Path == "/step" {
				identity = strings.TrimSuffix(d.id, ":send:0")
			}
			if err != nil || r.Method != "POST" || !records.ValidID(identity) {
				t.Error("invalid example")
			}
			examples <- example{r.URL.Path, string(body), d.id, r.Header.Get("X-Workflow-Region")}
			if r.URL.Path == "/private-primary" {
				w.WriteHeader(http.StatusServiceUnavailable)
			} else {
				w.WriteHeader(http.StatusAccepted)
			}
			_, _ = w.Write([]byte("private-echo"))
			return
		}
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
		if p.URL != origin+"/step" && p.URL != origin+"/accept" && p.URL != origin+"/unavailable" && p.URL != origin+"/private-dispatch" && p.URL != origin+"/private-primary" && p.URL != origin+"/private-secondary" {
			t.Error("unexpected destination")
			return workflows.HTTPResponse{}, records.ErrInvalid
		}
		req, err := http.NewRequestWithContext(ctx, p.Method, server.URL+p.URL[len(origin):], bytes.NewReader(p.Body))
		if err != nil {
			return workflows.HTTPResponse{}, err
		}
		req.Header.Set("Idempotency-Key", id)
		for name, value := range p.Headers {
			req.Header.Set(name, value)
		}
		res, err := server.Client().Do(req)
		if err != nil {
			return workflows.HTTPResponse{}, err
		}
		defer res.Body.Close()
		body, err := io.ReadAll(res.Body)
		return workflows.HTTPResponse{Status: res.StatusCode, Body: string(body)}, err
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
			if secondary.State == "retrying" && secondary.Status == http.StatusServiceUnavailable {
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

		t.Run("selection action sends per row or in batches per recipient", func(t *testing.T) {
			web := admin
			web.T = t
			var saved integrations.OutgoingRule
			web.call("POST", root, object{
				"label": "On demand", "active": true, "scope": "record", "object": "JobSample", "trigger": object{},
				"http":       object{"origin": origin, "method": "POST", "url": object{"literal": "/private-dispatch"}, "bodyMode": "fields", "bodyFields": []string{"name"}},
				"additional": object{"active": true, "origin": origin, "url": object{"literal": "/private-secondary"}},
			}, 201, &saved)
			var next records.Row
			web.call("POST", web.recordsPath("JobSample"), object{"values": object{"name": "Next", "memo": "hidden"}}, 201, &next)
			const edit = "/api/web/admin/workflow-actions/dispatch"
			const command = "/api/v1/actions/dispatch"
			settings := object{"label": "Dispatch", "object": "JobSample", "scope": "selection", "placements": []string{"api", "button"}}
			action := object{"revision": 0, "outgoingId": saved.ID, "settings": settings}
			web.call("PUT", edit, action, 200, nil)
			var managed workflows.ManagedAction
			web.call("GET", edit, nil, 200, &managed)
			if managed.OutgoingID != saved.ID || managed.Published != saved.Revision || managed.Settings.Scope != "selection" {
				t.Fatal(managed)
			}
			var key struct{ Token, UserID string }
			web.call("POST", "/api/web/admin/api-keys", object{"name": "Dispatch", "scopes": []string{"records:read", "records:write"}}, 201, &key)
			api := recordHTTPFixture{T: t, addr: web.addr, client: &http.Client{Timeout: 10 * time.Second}, key: key.Token}
			input := object{"ids": []string{next.ID, row.ID}}
			api.call("POST", command+"/preview", input, 403, nil)
			web.call("POST", web.recordsPath("Role"), object{"values": object{"name": "Dispatcher", "key": "dispatcher", "users": []object{{"id": key.UserID}}}}, 201, nil)
			web.grantRole("dispatcher", func(def *metadata.RoleTemplate) { def.Admin["crm"]["read"] = true }, map[string][]string{"JobSample": {"read"}})
			var paths struct{ Paths map[string]json.RawMessage }
			api.call("GET", "/api/v1/openapi.json", nil, 200, &paths)
			if paths.Paths[command+"/run"] == nil {
				t.Fatal("action missing from discovery")
			}
			for _, bad := range []object{{"id": row.ID}, {"ids": []string{row.ID, row.ID}}, {"ids": []string{}}} {
				api.call("POST", command+"/preview", bad, 400, nil)
				web.call("POST", "/api/web/actions/dispatch/preview", bad, 400, nil)
			}
			api.call("POST", command+"/preview", input, 200, nil)
			web.call("POST", "/api/web/actions/dispatch/preview", input, 200, nil)
			var receipt, replay workflows.Receipt
			api.idempotencyKey = "send-selection"
			api.call("POST", command+"/run", input, 202, &receipt)
			api.call("POST", command+"/run", object{"ids": []string{row.ID, next.ID}}, 409, nil)
			settings["placements"] = []string{"button"}
			action["revision"] = 1
			web.call("PUT", edit, action, 200, nil)
			api.call("POST", command+"/run", input, 202, &replay)
			if receipt != replay || !records.ValidID(receipt.ID) {
				t.Fatal("lost receipt after changing the action", receipt, replay)
			}
			api.idempotencyKey = "next"
			api.call("POST", command+"/run", input, 404, nil)
			seen := map[string]bool{}
			positions := map[string]int{}
			deadline := time.After(10 * time.Second)
			for range 4 {
				select {
				case got := <-examples:
					var record workflows.HTTPRecord
					want := []records.Row{next, row}
					i := positions[got.path]
					if seen[got.id] || i >= len(want) || json.Unmarshal([]byte(got.body), &record) != nil || record.Event != "action" || record.ID != want[i].ID || len(record.Data) != 1 || record.Data["name"] != want[i].Values["name"] {
						t.Fatal("wrong delivery or rows out of order", got)
					}
					seen[got.id] = true
					positions[got.path]++
				case <-deadline:
					t.Fatal("missing requests", positions)
				}
			}
			var history struct{ Items []integrations.Delivery }
			web.call("GET", root+"/"+saved.ID+"/history", nil, 200, &history)
			if len(history.Items) != 4 {
				t.Fatal("duplicate delivery", history)
			}
			// Switch the same rule to batches, keeping both private URLs.
			web.call("PUT", root+"/"+saved.ID, object{
				"revision": saved.Revision, "label": saved.Label, "active": true, "scope": "record", "object": "JobSample", "trigger": object{},
				"http":    object{"origin": origin, "method": "POST", "bodyMode": "fields", "bodyFields": []string{"name"}, "batchSize": 10},
				"keepURL": true, "additional": saved.Additional,
			}, 200, &saved)
			if saved.HTTP.BatchSize == nil || *saved.HTTP.BatchSize != 10 || !saved.KeepURL {
				t.Fatal("missing safe batch setting")
			}
			settings["placements"] = []string{"api", "button"}
			action["revision"] = 2
			web.call("PUT", edit, action, 200, nil)
			api.idempotencyKey = "send-batch"
			api.call("POST", command+"/run", input, 202, &receipt)
			api.call("POST", command+"/run", input, 202, &replay)
			if receipt != replay {
				t.Fatal("batch replay changed its identity")
			}
			const draftPath = "/api/web/admin/workflows/batchStep"
			web.call("PUT", draftPath, object{"revision": 0, "definition": object{
				"label": "Batch step", "object": "JobSample", "scope": "selection", "placements": []string{"button"}, "start": "send",
				"nodes": object{"send": object{"kind": "http", "next": "done", "http": object{
					"origin": origin, "method": "POST", "url": object{"literal": "/step"}, "bodyMode": "fields", "bodyFields": []string{"name"}, "batchSize": 10,
				}}, "done": object{"kind": "end"}},
			}}, 200, nil)
			web.call("POST", draftPath+"/publish", object{"revision": 1, "active": true}, 200, nil)
			web.idempotencyKey = "send-step"
			var step workflows.Receipt
			web.call("POST", "/api/web/actions/batchStep/run", input, 202, &step)
			web.idempotencyKey = ""
			want := map[string]string{"/private-dispatch": "action", "/private-secondary": "action", "/step": "button"}
			deadline = time.After(10 * time.Second)
			for len(want) > 0 {
				select {
				case got := <-examples:
					var items []workflows.HTTPRecord
					if seen[got.id] || want[got.path] == "" || json.Unmarshal([]byte(got.body), &items) != nil || len(items) != 2 {
						t.Fatal("unexpected batch delivery")
					}
					if got.path == "/step" && got.id != step.ID+":send:0" {
						t.Fatal("wrong step delivery key")
					}
					for i, wantRow := range []records.Row{next, row} {
						item := items[i]
						if item.ID != wantRow.ID || item.Event != want[got.path] || len(item.Data) != 1 || item.Data["name"] != wantRow.Values["name"] {
							t.Fatal("wrong batch projection or order")
						}
					}
					seen[got.id] = true
					delete(want, got.path)
				case <-deadline:
					t.Fatal("missing batch delivery", want)
				}
			}
			web.call("DELETE", root+"/"+saved.ID, object{"revision": saved.Revision}, 204, nil)
		})
		t.Run("test inactive webhook with private request settings", func(t *testing.T) {
			admin.T = t
			var saved object
			admin.call("POST", root, object{
				"label": "Private", "active": false, "primaryDisabled": true, "object": "JobSample", "scope": "record", "trigger": object{"events": []string{"create"}},
				"additional": object{"active": false, "origin": origin, "url": object{"literal": "/private-secondary"}},
				"http": object{"origin": origin, "method": "POST", "url": object{"literal": "/private-primary"},
					"bodyMode": "raw", "rawBody": "private-body {{context.id}}",
					"headerEntries": []object{{"key": object{"literal": "X-Workflow-Region"}, "value": object{"literal": "private-header"}}}},
			}, 201, &saved)
			path := root + "/" + saved["id"].(string)
			saved["recordId"] = row.ID
			var raw json.RawMessage
			admin.call("POST", root+"/preview", saved, 200, &raw)
			var preview integrations.OutgoingExample
			if len(examples) != 0 || bytes.Contains(raw, []byte("private-")) || json.Unmarshal(raw, &preview) != nil || len(preview.Items) != 2 || preview.Version != row.Version {
				t.Fatal("preview sent a request, exposed private values or missed a recipient")
			}
			saved["version"], saved["preparedAt"] = preview.Version, preview.PreparedAt
			withoutCSRF := admin
			withoutCSRF.csrf = ""
			withoutCSRF.call("POST", root+"/test", saved, 403, nil)
			saved["revision"] = 2
			admin.call("POST", root+"/test", saved, 409, nil)
			saved["revision"] = 1
			extra := saved["additional"]
			saved["additional"] = object{"origin": origin, "active": false, "url": object{"literal": "/replacement"}}
			admin.call("POST", root+"/test", saved, 400, nil)
			saved["additional"] = extra
			admin.call("POST", root+"/test", saved, 200, &raw)
			var result integrations.OutgoingExample
			if bytes.Contains(raw, []byte("private-")) || json.Unmarshal(raw, &result) != nil || len(result.Items) != 2 ||
				result.Items[0].Destination != "primary" || result.Items[0].Status != 503 || result.Items[1].Destination != "additional" || result.Items[1].Status != 202 {
				t.Fatal("unexpected recipient results or reflected private values")
			}
			if len(examples) != 2 {
				t.Fatal("expected exactly two example requests")
			}
			first, second := <-examples, <-examples
			if first.id == second.id || first.path == second.path {
				t.Fatal("duplicate request")
			}
			for _, got := range []example{first, second} {
				if got.region != "private-header" || got.body != "private-body "+row.ID {
					t.Fatal("private settings were lost")
				}
			}
			var actual integrations.OutgoingRule
			admin.call("GET", path, nil, 200, &actual)
			if actual.Revision != 1 || actual.Active || !actual.PrimaryDisabled || actual.Additional == nil || actual.Additional.Active {
				t.Fatal("test changed the rule")
			}
			var history struct{ Items []integrations.Delivery }
			admin.call("GET", path+"/history", nil, 200, &history)
			if len(history.Items) != 0 {
				t.Fatal("test entered regular history")
			}
		})
	}
}
