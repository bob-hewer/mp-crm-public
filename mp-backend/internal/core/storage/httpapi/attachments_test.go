package httpapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"mpcrm/internal/core/access"
	"mpcrm/internal/core/records"
	"mpcrm/internal/core/storage"
)

type avatarClaims struct {
	storage.Claims
	id     string
	source storage.RelationSource
}

func (c *avatarClaims) CheckRelationAvatar(_ context.Context, _ access.Principal, id string, source storage.RelationSource) error {
	c.id, c.source = id, source
	return records.ErrNotFound
}

func TestRelationAvatarDownloadRequest(t *testing.T) {
	const (
		id       = "e9c9172a-db8b-42ca-8f02-dbcaa3e0cadb"
		record   = "edf33624-09df-4b79-82a4-145f170efebe"
		download = "/attachments/" + id
		source   = "sourceObject=Order&sourceId=" + record + "&sourceField=customer"
	)
	out := PublicResponses{
		Error: func(w http.ResponseWriter, status int, _, _ string) { w.WriteHeader(status) },
	}
	for _, tc := range []struct {
		name, method, path, query string
		status                    int
	}{
		{"complete", "GET", download, source, 404},
		{"invalid object", "GET", download, "sourceObject=Order/Other&sourceId=" + record + "&sourceField=customer", 400},
		{"invalid field", "GET", download, "sourceObject=Order&sourceId=" + record + "&sourceField=customer.avatar", 400},
		{"missing object", "GET", download, "sourceId=" + record + "&sourceField=customer", 400},
		{"missing field", "GET", download, "sourceObject=Order&sourceId=" + record, 400},
		{"missing record", "GET", download, "sourceObject=Order&sourceField=customer", 400},
		{"invalid record", "GET", download, "sourceObject=Order&sourceId=x&sourceField=customer", 400},
		{"empty field", "GET", download, "sourceObject=Order&sourceId=" + record + "&sourceField=", 400},
		{"duplicate", "GET", download, source + "&sourceField=customer", 400},
		{"unknown", "GET", download, source + "&other=1", 400},
		{"metadata", "GET", download + "/info", source, 400},
		{"stage", "POST", "/attachments", source, 400},
		{"discard", "DELETE", download, source, 400},
		{"crop", "POST", download + "/crop", source, 400},
		{"profile", "GET", "/profile/avatar", source, 400},
	} {
		for _, apiType := range []string{"browser", "integration"} {
			if apiType == "integration" && tc.path == "/profile/avatar" {
				continue
			}
			t.Run(apiType+"/"+tc.name, func(t *testing.T) {
				claims := &avatarClaims{}
				api := Public{Attachments: storage.Attachments{Files: new(storage.Service), Claims: claims}}
				_, handle, ok := api.MatchAttachment(tc.path, apiType == "browser", out)
				if !ok {
					t.Fatal("missing route")
				}
				response := httptest.NewRecorder()
				handle(response, httptest.NewRequest(tc.method, tc.path+"?"+tc.query, nil), access.Principal{})
				if response.Code != tc.status {
					t.Fatalf("status %d, want %d", response.Code, tc.status)
				}
				if tc.status == 400 {
					if claims.id != "" {
						t.Fatal("authorized malformed request")
					}
				} else if claims.id != id || claims.source != (storage.RelationSource{Object: "Order", RecordID: record, Field: "customer"}) {
					t.Fatal("wrong relation claim", claims.id, claims.source)
				}
			})
		}
	}
}
