package app

import (
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"

	"mpcrm/internal/core/metadata"
	"mpcrm/internal/jsonutil"
)

const pendingObjectSave = "object-save.pending"

// Access to this private staging slot is serialized by the catalog publisher.
// Unlike a random filename, it is recoverable even after a crash before Link.
const preparingObjectSave = "object-save.preparing"
const maxObjectJournalBytes = 16 << 20

// One private journal bridges the database commit and several independent
// renames on the instance filesystem. Contents preserve the exact source bytes.
type objectSaveJournal struct {
	Version   int    `json:"version"`
	Directory string `json:"directory"`
	Base      string `json:"base"`
	Next      string `json:"next"`
	// The random basename also identifies a temporary sibling left by a crash.
	Temporary string                    `json:"temporary"`
	Objects   map[string]objectSaveFile `json:"objects"`
}

type objectSaveFile struct {
	Before   string `json:"before"` // Empty means that no file existed.
	Contents []byte `json:"contents"`
}

func saveHash(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}
func validSaveHash(s string) bool {
	b, e := hex.DecodeString(s)
	return e == nil && len(b) == sha256.Size && strings.ToLower(s) == s
}

func (j *objectSaveJournal) validate() error {
	suffix, prefixed := strings.CutPrefix(j.Temporary, ".mpcrm-save-")
	if j.Version != 1 || !filepath.IsAbs(j.Directory) || !validSaveHash(j.Base) || !validSaveHash(j.Next) ||
		!prefixed || !validSaveHash(suffix) || len(j.Objects) == 0 {
		return errors.New("invalid object save journal header")
	}
	for name, f := range j.Objects {
		if !metadata.ValidObjectKey(name) || f.Before != "" && !validSaveHash(f.Before) {
			return fmt.Errorf("invalid object save entry %q", name)
		}
		if _, err := jsonutil.ParseObject(f.Contents); err != nil {
			return fmt.Errorf("invalid source for %s: %w", name, err)
		}
	}
	return nil
}

// Open each component relative to a pinned directory. OpenRoot follows links,
// so also require the open descriptor and the checked non-link entry to agree.
func saveChildDir(parent *os.Root, name string, create bool) (*os.Root, error) {
	info, err := parent.Lstat(name)
	created := false
	if errors.Is(err, os.ErrNotExist) && create {
		if err := parent.Mkdir(name, 0770); err != nil {
			return nil, err
		}
		created = true
		info, err = parent.Lstat(name)
	}
	if err != nil {
		return nil, err
	}
	if !info.IsDir() {
		return nil, fmt.Errorf("%q is not a real directory", name)
	}
	child, err := parent.OpenRoot(name)
	if err != nil {
		return nil, err
	}
	actual, err := child.Stat(".")
	if err == nil && !os.SameFile(info, actual) {
		err = fmt.Errorf("directory %q changed while opening", name)
	}
	if err == nil && created {
		// Keep the host installation group on descendants regardless of daemon umask.
		var d *os.File
		d, err = child.Open(".")
		if err == nil {
			err = errors.Join(d.Chmod(os.ModeSetgid|0770), d.Sync(), d.Close())
		}
		if err == nil {
			err = syncSaveRoot(parent)
		}
	}
	if err != nil {
		child.Close()
		return nil, err
	}
	return child, nil
}

func openSaveRoot(path string) (*os.Root, error) {
	if path == "" {
		return nil, errors.New("missing object save directory")
	}
	if !filepath.IsAbs(path) {
		wd, err := os.Getwd()
		if err != nil {
			return nil, err
		}
		// Keep the original components. Cleaning link/.. would bypass link checks.
		path = wd + "/" + path
	}
	root, err := os.OpenRoot("/")
	if err != nil {
		return nil, err
	}
	parents := []*os.Root{root}
	defer func() {
		for _, dir := range parents {
			dir.Close()
		}
	}()
	for _, part := range strings.Split(path, "/") {
		last := len(parents) - 1
		switch part {
		case "", ".":
		case "..":
			if last > 0 {
				parents[last].Close()
				parents = parents[:last]
			}
		default:
			child, err := saveChildDir(parents[last], part, false)
			if err != nil {
				return nil, err
			}
			parents = append(parents, child)
		}
	}
	last := len(parents) - 1
	current := parents[last]
	parents = parents[:last]
	return current, nil
}

func openObjectDir(path string, create bool) (*os.Root, error) {
	root, err := openSaveRoot(path)
	if err != nil {
		return nil, err
	}
	defer root.Close()
	defs, err := saveChildDir(root, "definition", create)
	if err != nil {
		return nil, err
	}
	defer defs.Close()
	return saveChildDir(defs, "objects", create)
}

func syncSaveRoot(root *os.Root) error {
	f, err := root.Open(".")
	if err != nil {
		return err
	}
	return errors.Join(f.Sync(), f.Close())
}

func openSaveFile(root *os.Root, name string) (*os.File, error) {
	// Nonblocking prevents a FIFO substituted for a file from stalling recovery.
	f, err := root.OpenFile(name, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err == nil && !info.Mode().IsRegular() {
		err = fmt.Errorf("%q is not a regular file", name)
	}
	if err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

func currentSaveHash(root *os.Root, name string) (string, error) {
	file, err := openSaveFile(root, name)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	defer file.Close()
	h := sha256.New()
	if _, err = io.Copy(h, file); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func hasObjectSave(stateDir string) (bool, error) {
	root, err := openSaveRoot(stateDir)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	defer root.Close()
	info, err := root.Lstat(pendingObjectSave)
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if !info.Mode().IsRegular() {
		return false, errors.New("object save journal is not a regular file")
	}
	return true, nil
}

func writeSaveTemporary(root *os.Root, name string, contents []byte, mode os.FileMode) error {
	f, err := root.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	if _, err = f.Write(contents); err == nil {
		err = f.Chmod(mode)
	}
	if err == nil {
		err = f.Sync()
	}
	if err = errors.Join(err, f.Close()); err != nil {
		return errors.Join(err, root.Remove(name))
	}
	return nil
}

func stageObjectSave(directory, stateDir, baseRevision, newRevision string, objects map[string]json.RawMessage) error {
	abs, err := filepath.Abs(directory)
	if err != nil {
		return err
	}
	j := objectSaveJournal{Version: 1, Directory: abs, Base: baseRevision, Next: newRevision, Temporary: ".mpcrm-save-" + saveHash([]byte(rand.Text())), Objects: make(map[string]objectSaveFile, len(objects))}
	for key, raw := range objects {
		j.Objects[key] = objectSaveFile{Contents: raw}
	}
	if err := j.validate(); err != nil {
		return err
	}
	state, err := openSaveRoot(stateDir)
	if err != nil {
		return err
	}
	defer state.Close()
	if err = checkJournalDirectory(state); err != nil {
		return err
	}
	obj, err := openObjectDir(directory, true)
	if err != nil {
		return err
	}
	defer obj.Close()
	for key, f := range j.Objects {
		f.Before, err = currentSaveHash(obj, key+".json")
		if err != nil {
			return err
		}
		j.Objects[key] = f
	}
	b, err := json.Marshal(&j)
	if err != nil {
		return err
	}
	journal := append([]byte(saveHash(b)+"\n"), b...)
	if len(journal) > maxObjectJournalBytes {
		return errors.New("object save journal too large")
	}
	// Link exclusively so a second stage can never displace a pending commit.
	if _, err = state.Lstat(pendingObjectSave); !errors.Is(err, os.ErrNotExist) {
		if err == nil {
			return errors.New("another object save is pending")
		}
		return err
	}
	if err = removeSaveTemporary(state, preparingObjectSave); err != nil {
		return err
	}
	if err = writeSaveTemporary(state, preparingObjectSave, journal, 0600); err != nil {
		return err
	}
	defer state.Remove(preparingObjectSave)
	if err = state.Link(preparingObjectSave, pendingObjectSave); err != nil {
		return err
	}
	if err = syncSaveRoot(state); err != nil {
		return err
	}

	// Prove the instance directory can be written before allowing the database
	// commit. Recovery knows the temporary name even after a crash in this probe.
	if err = writeSaveTemporary(obj, j.Temporary, nil, 0660); err == nil {
		err = removeSaveTemporary(obj, j.Temporary)
	}
	if err == nil {
		err = syncSaveRoot(obj)
	}
	if err != nil {
		// Even if the revisions are equal, staging must never modify a live source.
		if cleanup := removeSaveTemporary(obj, j.Temporary); cleanup != nil {
			return errors.Join(err, cleanup)
		}
		// If the scratch unlink is not durable, retain the journal for recovery.
		if cleanup := syncSaveRoot(obj); cleanup != nil {
			return errors.Join(err, cleanup)
		}
		if cleanup := state.Remove(pendingObjectSave); cleanup != nil {
			return errors.Join(err, cleanup)
		}
		return errors.Join(err, syncSaveRoot(state))
	}
	return nil
}

func checkJournalDirectory(root *os.Root) error {
	info, err := root.Stat(".")
	if err != nil {
		return err
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || stat.Uid != uint32(os.Geteuid()) || info.Mode().Perm()&0077 != 0 {
		return errors.New("object save journal requires a private state directory")
	}
	return nil
}

func readObjectJournal(state *os.Root) (*objectSaveJournal, error) {
	f, err := openSaveFile(state, pendingObjectSave)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	raw, err := io.ReadAll(io.LimitReader(f, maxObjectJournalBytes+1))
	if err != nil {
		return nil, err
	}
	prefix, b, ok := bytes.Cut(raw, []byte("\n"))
	if !ok || len(raw) > maxObjectJournalBytes || string(prefix) != saveHash(b) {
		return nil, errors.New("object save journal checksum mismatch")
	}
	var j objectSaveJournal
	if err = json.Unmarshal(b, &j); err != nil {
		return nil, err
	}
	// Journals are written only by this binary. Reject duplicate, unknown and
	// omitted keys as well as future on-disk formats before writing any file.
	expected, err := json.Marshal(&j)
	if err != nil || !bytes.Equal(expected, b) {
		return nil, errors.New("invalid object save journal encoding")
	}
	if err = j.validate(); err != nil {
		return nil, err
	}
	return &j, nil
}

// Unlinking a regular temporary file cannot change the contents of a linked
// file. Never follow, truncate or replace an unexpected nonregular entry.
func removeSaveTemporary(dir *os.Root, name string) error {
	info, err := dir.Lstat(name)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if !info.Mode().IsRegular() {
		return errors.New("object save temporary is not a regular file")
	}
	return dir.Remove(name)
}

func recoverObjectSave(directory, stateDir, acceptedRevision string) error {
	state, err := openSaveRoot(stateDir)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer state.Close()
	j, err := readObjectJournal(state)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if err = checkJournalDirectory(state); err != nil {
		return err
	}
	abs, err := filepath.Abs(directory)
	if err != nil {
		return err
	}
	if abs != j.Directory {
		return errors.New("pending object save belongs to a different instance directory")
	}
	if acceptedRevision != j.Base && acceptedRevision != j.Next {
		return errors.New("pending object save does not match the database revision")
	}
	obj, err := openObjectDir(directory, false)
	if err != nil {
		return err
	}
	defer obj.Close()
	if err = removeSaveTemporary(obj, j.Temporary); err != nil {
		return err
	}
	if acceptedRevision == j.Next {
		for _, key := range slices.Sorted(maps.Keys(j.Objects)) {
			if err = finishObjectFile(obj, j.Temporary, key, j.Objects[key]); err != nil {
				return err
			}
		}
	}
	if err = syncSaveRoot(obj); err != nil {
		return err
	}
	// A crash after linking the private journal may leave its original name.
	if err = removeSaveTemporary(state, preparingObjectSave); err != nil {
		return err
	}
	if err = state.Remove(pendingObjectSave); err != nil {
		return err
	}
	return syncSaveRoot(state)
}

func finishObjectFile(obj *os.Root, temporary, key string, f objectSaveFile) error {
	dst := key + ".json"

	now, err := currentSaveHash(obj, dst)
	if err != nil {
		return err
	}
	want := saveHash(f.Contents)
	if now == want {
		return nil
	}
	if now != f.Before {
		return fmt.Errorf("object file %s was changed outside the pending save", key)
	}
	if err = writeSaveTemporary(obj, temporary, f.Contents, 0660); err != nil {
		return err
	}
	// Recheck the preimage immediately before the atomic file replacement.
	now, err = currentSaveHash(obj, dst)
	if err != nil {
		return err
	}
	if now != f.Before {
		return fmt.Errorf("object file %s changed during save", key)
	}
	if now == "" {
		if err = obj.Link(temporary, dst); err != nil {
			return err
		}
		if err = obj.Remove(temporary); err != nil {
			return err
		}
	} else if err = obj.Rename(temporary, dst); err != nil {
		return err
	}
	return nil
}
