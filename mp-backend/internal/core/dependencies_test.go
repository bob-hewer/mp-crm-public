package core_test

import (
	"os/exec"
	"strings"
	"testing"
)

// Check the complete production import graph. An indirect dependency on an
// adapter would also couple the core rules to its transport or storage.
func TestCoreIsIndependentOfAdapters(t *testing.T) {
	out, err := exec.CommandContext(t.Context(), "go", "list", "-mod=readonly", "-deps", "-f", "{{.ImportPath}}", "./...").CombinedOutput()
	if err != nil {
		t.Fatalf("inspect core dependencies: %v\n%s", err, out)
	}
	for _, path := range strings.Fields(string(out)) {
		switch {
		case path == "mpcrm/internal/core", strings.HasPrefix(path, "mpcrm/internal/core/"), strings.HasPrefix(path, "mpcrm/internal/utils/"):
			continue
		case strings.HasPrefix(path, "mpcrm/"), strings.HasPrefix(path, "github.com/jackc/pgx/"), strings.HasPrefix(path, "github.com/redis/go-redis/"), path == "github.com/spf13/cobra":
			t.Errorf("core imports infrastructure package %s", path)
		}
	}
}
