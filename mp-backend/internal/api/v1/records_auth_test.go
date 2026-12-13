package v1

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"testing"

	"mpcrm/internal/api/recordhttp"
	"mpcrm/internal/core/records"
	"mpcrm/internal/iam"
)

type revokedRecordReader struct {
	records.Repository
	called bool
}

func (s *revokedRecordReader) GetWithImages(_ context.Context, p iam.Principal, object, id string, _ records.ImageOptions, _ ...string) (records.Row, error) {
	s.called = p.SubjectID == "integration" && p.KeyID == "key-id" && object == "Project" && id == "ef399da7-7e06-4759-8c11-bb4821416dba"
	return records.Row{}, fmt.Errorf("credential recheck in transaction: %w", iam.ErrInvalidCredential)
}

func TestRevokedKeyAfterInitialAuthenticationStillReceivesBearerChallenge(t *testing.T) {
	repo := new(revokedRecordReader)
	keys := keyDecision(iam.Principal{SubjectID: "integration", KeyID: "key-id", KeyScopes: []string{iam.RecordReadScope}}, nil)
	h := NewRecordRouter(keys, &recordhttp.Handler{Repository: repo})
	out := call(t, h, http.MethodGet, "/records/Project/ef399da7-7e06-4759-8c11-bb4821416dba", "Bearer pending")
	var body errorResponse
	if !repo.called || out.Code != 401 || out.Header().Get("WWW-Authenticate") != "Bearer" || json.Unmarshal(out.Body.Bytes(), &body) != nil || body.Error.Code != "UNAUTHORIZED" {
		t.Fatalf("inner credential rejection returned %d %v %s", out.Code, out.Header(), out.Body.String())
	}
}
