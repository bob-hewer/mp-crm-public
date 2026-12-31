package metadata

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io/fs"
	"maps"
	"path"
	"slices"
	"strings"
	"time"
)

// Layers is one publication's compiler input. A nil Factory identifies a
// pre-cutover installation. Legacy contains only checksums for deferred cleanup.
type Layers struct {
	Digest, Generation, CompiledHash string
	Factory, Custom                  Documents
	Legacy                           map[string]string
}

func (c *Catalog) WithLayers(l Layers) *Catalog {
	next := c.WithSourceFiles(l.Custom)
	next.layers = &l
	return next
}
func (c *Catalog) Layers() *Layers          { return c.layers }
func (c *Catalog) RoleIdentities() RoleKeys { return maps.Clone(c.roleKeys.byKey) }

// Documents adapts already decoded PostgreSQL rows to the same read-only
// compiler interface used by the distribution. It never opens an OS path.
type Documents map[string][]byte

func CollectFactory(root fs.FS) (Documents, error) {
	docs := Documents{}
	err := walkLayer(root, true, func(name string) error {
		raw, err := fs.ReadFile(root, name)
		if err == nil {
			docs[name] = raw
		}
		return err
	})
	return docs, err
}

func (d Documents) Fingerprint() string {
	h := sha256.New()
	for _, key := range slices.Sorted(maps.Keys(d)) {
		fmt.Fprintf(h, "%d:%s%d:", len(key), key, len(d[key]))
		h.Write(d[key])
	}
	return hex.EncodeToString(h.Sum(nil))
}

// CanonicalDocument ensures a round trip does not advance a source revision.
func CanonicalDocument(body map[string]any, format, revision int) ([]byte, error) {
	encoded, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	content := fmt.Appendf(nil, `{"FormatVersion":%d,"RevisionVersion":%d`, format, revision)
	if len(encoded) > 2 {
		content = append(content, ',')
		content = append(content, encoded[1:len(encoded)-1]...)
	}
	content = append(content, '}')
	var formatted bytes.Buffer
	if err = json.Indent(&formatted, content, "", "  "); err != nil {
		return nil, err
	}
	return append(formatted.Bytes(), '\n'), nil
}

type documentFile struct {
	*bytes.Reader
	name string
	mode fs.FileMode
	docs Documents
}

func (f documentFile) Name() string               { return path.Base(f.name) }
func (f documentFile) Mode() fs.FileMode          { return f.mode }
func (f documentFile) ModTime() time.Time         { return time.Time{} }
func (f documentFile) IsDir() bool                { return f.mode.IsDir() }
func (f documentFile) Sys() any                   { return nil }
func (f documentFile) Stat() (fs.FileInfo, error) { return f, nil }
func (f documentFile) Close() error               { return nil }
func (f documentFile) ReadDir(n int) ([]fs.DirEntry, error) {
	if !f.IsDir() || n > 0 {
		return nil, fs.ErrInvalid
	}
	prefix := f.name + "/"
	if f.name == "." {
		prefix = ""
	}
	entries := map[string]fs.DirEntry{}
	for name, raw := range f.docs {
		rest, ok := strings.CutPrefix(name, prefix)
		if !ok {
			continue
		}
		child, _, dir := strings.Cut(rest, "/")
		mode := fs.FileMode(0444)
		if dir {
			mode = fs.ModeDir | 0555
			raw = nil
		}
		entries[child] = fs.FileInfoToDirEntry(documentFile{bytes.NewReader(raw), prefix + child, mode, f.docs})
	}
	result := make([]fs.DirEntry, 0, len(entries))
	for _, name := range slices.Sorted(maps.Keys(entries)) {
		result = append(result, entries[name])
	}
	return result, nil
}
func (d Documents) ImmutableMetadata() {}
func (d Documents) Open(name string) (fs.File, error) {
	if raw, ok := d[name]; ok {
		return documentFile{bytes.NewReader(raw), name, 0444, d}, nil
	}
	if name != "." {
		found := false
		for key := range d {
			if strings.HasPrefix(key, name+"/") {
				found = true
				break
			}
		}
		if !found {
			return nil, fs.ErrNotExist
		}
	}
	return documentFile{bytes.NewReader(nil), name, fs.ModeDir | 0555, d}, nil
}
