package storageadapter

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"syscall"

	"mpcrm/internal/utils/statefile"
)

const localVolumeMarker = ".mpcrm-volume"
const volumeBinding = "local-volume"

var errVolume = errors.New("local storage volume does not match installation state")

// Pair a private marker on the local volume with the installation state. An
// absent mount or an edited STORAGE_DIR must never silently split file history.
func localVolumeGuard(dir string, key []byte) func(*os.Root, bool) error {
	sign := func(id string) string {
		m := hmac.New(sha256.New, key)
		m.Write([]byte("mpcrm-local-storage/v1/" + id))
		return hex.EncodeToString(m.Sum(nil))
	}
	return func(root *os.Root, creating bool) error {
		state, err := os.ReadFile(filepath.Join(dir, volumeBinding))
		fresh := errors.Is(err, os.ErrNotExist)
		if err != nil && !fresh {
			return err
		}
		read := func() (string, error) {
			f, err := root.OpenFile(localVolumeMarker, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
			if err != nil {
				return "", err
			}
			defer f.Close()
			st, err := f.Stat()
			if err != nil || !st.Mode().IsRegular() || st.Size() > 160 {
				return "", errVolume
			}
			b, err := io.ReadAll(io.LimitReader(f, 161))
			if err != nil {
				return "", err
			}
			line := strings.TrimSuffix(string(b), "\n")
			id, mac, ok := strings.Cut(line, ".")
			if !ok || len(id) != 32 || !hmac.Equal([]byte(mac), []byte(sign(id))) {
				return "", errVolume
			}
			return line, nil
		}
		marker, err := read()
		if errors.Is(err, os.ErrNotExist) && creating && fresh {
			var nonce [16]byte
			rand.Read(nonce[:])
			id := hex.EncodeToString(nonce[:])
			if err = publishVolumeMarker(root, id+"."+sign(id)); err != nil {
				return err
			}
			marker, err = read()
		}
		if err != nil {
			return err
		}
		if fresh && creating {
			if err = statefile.CreateMarker(dir, volumeBinding, marker); err != nil {
				return err
			}
			state, err = os.ReadFile(filepath.Join(dir, volumeBinding))
			if err != nil {
				return err
			}
		}
		if string(state) != marker+"\n" {
			return errVolume
		}
		return nil
	}
}

func publishVolumeMarker(root *os.Root, value string) error {
	temp := ".volume-" + rand.Text()
	f, err := root.OpenFile(temp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer root.Remove(temp)
	if _, err = f.WriteString(value + "\n"); err == nil {
		err = f.Sync()
	}
	if err = errors.Join(err, f.Close()); err != nil {
		return err
	}
	if err = root.Link(temp, localVolumeMarker); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	d, err := root.Open(".")
	if err != nil {
		return err
	}
	defer d.Close()
	return d.Sync()
}
