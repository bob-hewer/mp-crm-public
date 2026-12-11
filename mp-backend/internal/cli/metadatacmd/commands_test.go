package metadatacmd

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/spf13/cobra"
	"mpcrm/internal/cli"
	"mpcrm/internal/core/access"
	"mpcrm/internal/core/metadata"
	"mpcrm/internal/core/metadata/instance"
	"mpcrm/internal/core/metadata/publication"
	"mpcrm/resources"
)

// The second commit completes before the first command writes either response frame.
func TestApplyCommandReportsItsOwnPublication(t *testing.T) {
	source := t.TempDir()
	var committed []string
	const roleID = "e77a9237-7623-42fc-ac6f-6ccc1e429a7d"
	svc := publication.New(resources.Factory(), instance.NewFiles(source, filepath.Join(t.TempDir(), "state")), publication.Acceptance{Apply: func(_ context.Context, c *metadata.Catalog, _ bool, _ string) error {
		committed = append(committed, c.Digest())
		return nil
	}, Current: func(context.Context) (string, error) {
		if len(committed) == 0 {
			return "", nil
		}
		return committed[len(committed)-1], nil
	}, RoleKeys: func(context.Context) (map[string]string, error) {
		return map[string]string{"operators": roleID}, nil
	}}, nil)
	publish := func(ctx context.Context) (*metadata.Catalog, error) {
		first, err := svc.PublishCatalog(ctx)
		if err != nil {
			return nil, err
		}
		dir := filepath.Join(source, "acl", "files")
		if err := os.MkdirAll(dir, 0700); err != nil {
			return nil, err
		}
		if err := os.WriteFile(filepath.Join(dir, "logs.json"), []byte(`{"operators":{"read":{}}}`), 0600); err != nil {
			return nil, err
		}
		return first, svc.Publish(ctx)
	}
	run := func(ctx context.Context, r cli.Request, out, diag io.Writer) error {
		return cli.RunRemote(ctx, r.Args, out, diag, []*cobra.Command{catalogCommands(svc.Snapshot, publish)})
	}
	request := httptest.NewRequest("POST", "/command", strings.NewReader(fmt.Sprintf(`{"version":%d,"args":["metadata","apply"],"cwd":"/"}`, cli.Version)))
	request.Header.Set("Content-Type", "application/json")
	response := catalogCommandRecorder{httptest.NewRecorder()}
	cli.NewHTTPServer(run, nil, nil).Handler.ServeHTTP(response, request)
	if len(committed) != 2 || committed[0] == committed[1] || committed[1] != svc.Snapshot().Digest() {
		t.Fatal("expected two distinct commits", committed, response.Body.String())
	}
	if !svc.Snapshot().AllowsResource("files", "logs", "read", access.Membership{Roles: map[string]bool{roleID: true}}) {
		t.Fatal("operator apply failed to resolve file ACL role key")
	}
	var stdout, result cli.Frame
	frames := json.NewDecoder(response.Body)
	if err := frames.Decode(&stdout); err != nil {
		t.Fatal(err)
	}
	if err := frames.Decode(&result); err != nil {
		t.Fatal(err)
	}
	data, _ := result.Data.(map[string]any)
	if stdout.Type != "output" || stdout.Text != committed[0]+"\n" || result.Type != "result" || result.ExitCode != 0 || data["revision"] != committed[0] {
		t.Fatalf("first apply returned another revision: output=%+v result=%+v commits=%v", stdout, result, committed)
	}
}

type catalogCommandRecorder struct{ *httptest.ResponseRecorder }

func (catalogCommandRecorder) SetReadDeadline(time.Time) error  { return nil }
func (catalogCommandRecorder) SetWriteDeadline(time.Time) error { return nil }
