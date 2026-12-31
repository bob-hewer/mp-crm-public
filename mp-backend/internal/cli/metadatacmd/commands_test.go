package metadatacmd

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http/httptest"

	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/spf13/cobra"
	"mpcrm/internal/cli"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/instance"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/resources"
)

func TestStatusCommandReportsAcceptedPublication(t *testing.T) {
	var current string
	svc := publication.New(resources.Factory(), instance.NewFiles(t.TempDir(), filepath.Join(t.TempDir(), "state")), publication.Acceptance{
		Apply:   func(_ context.Context, c *metadata.Catalog, _ bool, _ string) error { current = c.Digest(); return nil },
		Current: func(context.Context) (string, error) { return current, nil },
	}, nil)
	if err := svc.Publish(t.Context()); err != nil {
		t.Fatal(err)
	}
	run := func(ctx context.Context, r cli.Request, out, diag io.Writer) error {
		return cli.RunRemote(ctx, r.Args, out, diag, []*cobra.Command{(Operator{Publisher: svc}).Commands()})
	}
	request := httptest.NewRequest("POST", "/command", strings.NewReader(fmt.Sprintf(`{"version":%d,"args":["metadata","status"],"cwd":"/"}`, cli.Version)))
	request.Header.Set("Content-Type", "application/json")
	response := catalogCommandRecorder{httptest.NewRecorder()}
	cli.NewHTTPServer(run, nil, nil).Handler.ServeHTTP(response, request)
	var stdout, result cli.Frame
	frames := json.NewDecoder(response.Body)
	if err := frames.Decode(&stdout); err != nil {
		t.Fatal(err)
	}
	if err := frames.Decode(&result); err != nil {
		t.Fatal(err)
	}
	data, _ := result.Data.(map[string]any)
	if stdout.Type != "output" || stdout.Text != current+"\n" || result.Type != "result" || result.ExitCode != 0 || data["revision"] != current {
		t.Fatalf("status returned another revision: output=%+v result=%+v current=%v", stdout, result, current)
	}
}

type catalogCommandRecorder struct{ *httptest.ResponseRecorder }

func (catalogCommandRecorder) SetReadDeadline(time.Time) error  { return nil }
func (catalogCommandRecorder) SetWriteDeadline(time.Time) error { return nil }

func TestNoManualMetadataApply(t *testing.T) {
	for _, cmd := range []*cobra.Command{ClientCommands(nil).Commands(), (Operator{Publisher: &publication.Service{}}).Commands()} {
		for _, sub := range cmd.Commands() {
			if sub.Name() == "apply" {
				t.Fatal("manual publication remains available")
			}
		}
	}
}
