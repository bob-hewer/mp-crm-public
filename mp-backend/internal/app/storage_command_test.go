package app

import (
	"context"
	"encoding/json"
	"io"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/spf13/cobra"

	"mpcrm/internal/cli"
	"mpcrm/internal/core/storage"
)

// The control transport sets deadlines, which httptest.ResponseRecorder does not implement.
type commandRecorder struct{ *httptest.ResponseRecorder }

func (commandRecorder) SetReadDeadline(time.Time) error  { return nil }
func (commandRecorder) SetWriteDeadline(time.Time) error { return nil }
func TestStatusCommandProtocolAndValidation(t *testing.T) {
	const privateRoot = "/private/crm/status-test"
	repo := statusRepository{root: privateRoot}
	s := storage.NewService(repo, statusDriver{}, nil)
	server := cli.NewHTTPServer(func(ctx context.Context, req cli.Request, out, diag io.Writer) error {
		return cli.RunRemote(ctx, req.Args, out, diag, []*cobra.Command{(storageOperator{files: s}).Commands()})
	}, nil, nil)
	for _, tt := range []struct {
		args  []string
		exit  int
		count int
	}{{[]string{"storage", "status"}, 0, 3}, {[]string{"storage", "status", "backups"}, 0, 1}, {[]string{"storage", "status", "unsupported"}, 2, 0}} {
		b, err := json.Marshal(cli.Request{Version: cli.Version, Args: tt.args, Cwd: "/"})
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest("POST", "/command", strings.NewReader(string(b)))
		req.Header.Set("Content-Type", "application/json")
		w := commandRecorder{httptest.NewRecorder()}
		server.Handler.ServeHTTP(w, req)
		raw := w.Body.String()
		if strings.Contains(raw, privateRoot) {
			t.Fatalf("leaked root in status: %s", raw)
		}
		var result struct {
			Type string `json:"type"`
			Exit int    `json:"exitCode"`
			Data struct {
				Purposes []storage.PurposeStatus `json:"purposes"`
			} `json:"data"`
		}
		lines := strings.Split(strings.TrimSpace(raw), "\n")
		if err = json.Unmarshal([]byte(lines[len(lines)-1]), &result); err != nil || result.Type != "result" || result.Exit != tt.exit || len(result.Data.Purposes) != tt.count {
			t.Fatalf("command %q: %s (%v)", tt.args, raw, err)
		}
		if tt.count == 1 && (result.Data.Purposes[0].Purpose != "backups" || !strings.Contains(raw, "not configured")) {
			t.Fatalf("wrong scope or omitted replica text: %s", raw)
		}
	}
}

type statusRepository struct {
	storage.Repository
	root string
}

func (r statusRepository) GetAssignment(_ context.Context, purpose string) (storage.Assignment, error) {
	return storage.Assignment{Purpose: purpose, PrimaryID: "local"}, nil
}
func (r statusRepository) GetConnection(_ context.Context, id string) (storage.Connection, error) {
	return storage.Connection{ID: id, Type: "local", Config: storage.Config{Type: "local", Root: r.root}}, nil
}
func (statusRepository) RepairStatus(context.Context, string, string) (int64, bool, error) {
	return 0, false, nil
}

type statusDriver struct{ storage.Driver }

func (statusDriver) Probe(context.Context, storage.Config) error { return nil }
