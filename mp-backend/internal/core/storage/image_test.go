package storage

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"io"
	"math"
	"testing"

	"mpcrm/internal/core/records/identity"
)

func imageFixture(t *testing.T) []byte {
	t.Helper()
	raster := image.NewNRGBA(image.Rect(0, 0, 1320, 330))
	for y := 0; y < 330; y++ {
		for x := 0; x < 1320; x++ {
			if x < 660 {
				raster.SetNRGBA(x, y, color.NRGBA{R: 255, A: 255})
			} else {
				raster.SetNRGBA(x, y, color.NRGBA{G: 255, A: 128})
			}
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, raster); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestRenderImageRecropsVerifiedOriginalAndPreservesTransparency(t *testing.T) {
	ctx := t.Context()
	s, repo, _, _ := fixture(t)
	source := imageFixture(t)
	file, err := s.Upload(ctx, Files, bytes.NewReader(source))
	if err != nil {
		t.Fatal(err)
	}
	// Original reads must still use the old assignment after an administrator
	// changes storage. Staging new variants uses the caller's current store.
	repo.assignment = Assignment{Purpose: Files, PrimaryID: "other"}
	for _, x := range []int{0, 660} {
		crop := ImageCrop{X: x, Width: 660, Height: 330}
		seen := map[string]File{}
		save := func(ctx context.Context, name string, in io.Reader) (File, error) {
			decoded, err := png.Decode(in)
			if err != nil {
				t.Fatal(err)
			}
			size := map[string]int{"small": 128, "preview": 512}[name]
			if decoded.Bounds() != image.Rect(0, 0, size, size/2) {
				t.Fatal(name, decoded.Bounds())
			}
			got := color.NRGBAModel.Convert(decoded.At(size/2, size/4)).(color.NRGBA)
			if x == 0 && (got.R != 255 || got.G != 0 || got.A != 255) || x > 0 && (got.R != 0 || got.G < 254 || got.A != 128) {
				t.Fatal(x, got)
			}
			f := File{ID: identity.New(), Purpose: Files}
			seen[name] = f
			return f, nil
		}
		info, err := s.RenderImage(ctx, file.ID, &crop, save)
		if err != nil || info.Format != "png" || info.Width != 1320 || info.Height != 330 || info.Crop != crop || info.Small.ID != seen["small"].ID || info.Preview.ID != seen["preview"].ID || info.Preview.Width != 512 || info.Small.Height != 64 {
			t.Fatal(info, err)
		}
	}
	_, body, err := s.Download(ctx, Files, file.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer body.Close()
	if raw, err := io.ReadAll(body); err != nil || !bytes.Equal(raw, source) {
		t.Fatal("original changed", err)
	}
	writes := 0
	info, err := s.RenderImage(ctx, file.ID, nil, func(_ context.Context, _ string, _ io.Reader) (File, error) {
		writes++
		if writes == 2 {
			return File{}, ErrUnavailable
		}
		return File{ID: identity.New(), Purpose: Files}, nil
	})
	if !errors.Is(err, ErrUnavailable) || info != (ImageInfo{}) || writes != 2 {
		t.Fatal(info, writes, err)
	}
}

func TestImageValidationAndSizeBounds(t *testing.T) {
	ctx := t.Context()
	src := imageFixture(t)
	for _, crop := range []ImageCrop{{}, {Width: -1, Height: 1}, {X: -1, Width: 1, Height: 1}, {Y: 330, Width: 1, Height: 1}, {X: math.MaxInt, Width: 2, Height: 1}, {X: 2, Width: math.MaxInt, Height: 1}} {
		if _, _, err := renderPNGs(ctx, bytes.NewReader(src), &crop); !errors.Is(err, ErrInvalid) {
			t.Fatal(crop, err)
		}
	}
	for _, raw := range [][]byte{nil, []byte("GIF89a"), []byte("<svg/>"), src[:44]} {
		if _, _, err := renderPNGs(ctx, bytes.NewReader(raw), nil); !errors.Is(err, ErrInvalid) {
			t.Fatal(err)
		}
	}
	for _, dims := range [][2]uint32{{8193, 1}, {5000, 4000}} {
		large := bytes.Clone(src)
		binary.BigEndian.PutUint32(large[16:20], dims[0])
		binary.BigEndian.PutUint32(large[20:24], dims[1])
		binary.BigEndian.PutUint32(large[29:33], crc32.ChecksumIEEE(large[12:29]))
		if _, _, err := renderPNGs(ctx, bytes.NewReader(large), nil); !errors.Is(err, ErrTooLarge) {
			t.Fatal(dims, err)
		}
	}
	s, r, _, _ := fixture(t)
	r.file = File{ID: identity.New(), Purpose: Files, Size: maxImageBytes + 1}
	if _, err := s.RenderImage(ctx, r.file.ID, nil, func(context.Context, string, io.Reader) (File, error) { t.Fatal("unexpected save"); return File{}, nil }); !errors.Is(err, ErrTooLarge) {
		t.Fatal(err)
	}
	canceled, stop := context.WithCancel(ctx)
	stop()
	if _, _, err := renderPNGs(canceled, bytes.NewReader(src), nil); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

func TestImageSmallJPEGAndWebP(t *testing.T) {
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, image.NewGray(image.Rect(0, 0, 3, 2)), nil); err != nil {
		t.Fatal(err)
	}
	webp, err := base64.StdEncoding.DecodeString("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA")
	if err != nil {
		t.Fatal(err)
	}
	for format, src := range map[string][]byte{"jpeg": buf.Bytes(), "webp": webp} {
		info, _, err := renderPNGs(t.Context(), bytes.NewReader(src), nil)
		if err != nil || info.Format != format || info.Width != info.Small.Width || info.Height != info.Preview.Height || info.Crop != (ImageCrop{Width: info.Width, Height: info.Height}) {
			t.Fatal(format, info, err)
		}
	}
}
