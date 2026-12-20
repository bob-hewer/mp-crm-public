// Command generalacl refreshes the initial factory ACL documents from General's
// role template. It works only on the packaging tree and never opens an instance.
package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io/fs"
	"mpcrm/internal/core/metadata"
	"os"
	"path/filepath"
	"reflect"
	"strings"
)

func main() {
	root := flag.String("root", "resources/metadata", "factory metadata directory")
	check := flag.Bool("check", false, "verify generated grants without writing")
	flag.Parse()
	if err := refresh(*root, *check); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
func refresh(root string, check bool) error {
	f := os.DirFS(root)
	spec, err := metadata.ReadGeneralRoleTemplate(f)
	if err != nil {
		return err
	}
	for _, ns := range []string{"objects", "admin", "files"} {
		dir := "acl/" + ns
		if ns == "objects" {
			dir = "definition/objects"
		}
		entries, err := fs.ReadDir(f, dir)
		if err != nil {
			return err
		}
		for _, e := range entries {
			key, ok := strings.CutSuffix(e.Name(), ".json")
			if !ok {
				continue
			}
			path := "acl/" + ns + "/" + e.Name()
			raw, err := fs.ReadFile(f, path)
			if err != nil && !(ns == "objects" && os.IsNotExist(err)) {
				return err
			}
			doc := map[string]any{}
			format := uint16(1)
			rev := uint16(0)
			if raw != nil {
				doc, _, rev, err = metadata.DecodeSourceFile(path, raw)
				if err != nil {
					return err
				}
			}
			var grants any
			changed := false
			if ns == "objects" {
				format = 2
				seed := spec.ObjectPolicy(metadata.GeneralRoleKey)
				grants = seed["general"]
				// An existing object's owner (for example Task.assignee)
				// is independent from the generated General grants.
				if _, bound := doc["$ownerField"]; !bound {
					doc["$ownerField"] = seed["$ownerField"]
					changed = true
				}
			} else {
				items, ok := doc["$actions"].([]any)
				if !ok {
					return fmt.Errorf("%s: missing actions", path)
				}
				var actions []string
				for _, a := range items {
					v, ok := a.(string)
					if !ok {
						return fmt.Errorf("%s: invalid action", path)
					}
					actions = append(actions, v)
				}
				grants, err = spec.ResourcePolicy(ns, key, actions)
				if err != nil {
					return err
				}
			}
			if !changed && reflect.DeepEqual(doc["general"], grants) {
				continue
			}
			if check {
				return fmt.Errorf("regenerate factory grants for %s", path)
			}
			doc["general"] = grants
			rev++
			if rev == 0 {
				rev = 1
			}
			body, err := json.Marshal(doc)
			if err != nil {
				return err
			}
			header := fmt.Sprintf(`{"FormatVersion":%d,"RevisionVersion":%d,`, format, rev)
			var out bytes.Buffer
			if err := json.Indent(&out, append([]byte(header), body[1:]...), "", "  "); err != nil {
				return err
			}
			if err = os.WriteFile(filepath.Join(root, path), append(out.Bytes(), '\n'), 0644); err != nil {
				return err
			}
		}
	}
	return nil
}
