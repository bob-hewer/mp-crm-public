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
	"image/gif"
	"image/jpeg"
	"image/png"
	"io"
	"math"
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"

	"mpcrm/internal/core/access"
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
		info, err := s.RenderImage(ctx, file.ID, Target{}, &crop, save)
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
	info, err := s.RenderImage(ctx, file.ID, Target{}, nil, func(_ context.Context, _ string, _ io.Reader) (File, error) {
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
		if _, _, err := renderPNGs(ctx, Target{}, bytes.NewReader(src), &crop); !errors.Is(err, ErrInvalid) {
			t.Fatal(crop, err)
		}
	}
	for _, raw := range [][]byte{nil, []byte("GIF89a"), []byte("<svg/>"), src[:44]} {
		if _, _, err := renderPNGs(ctx, Target{}, bytes.NewReader(raw), nil); !errors.Is(err, ErrInvalid) {
			t.Fatal(err)
		}
	}
	for _, dims := range [][2]uint32{{8193, 1}, {5000, 4000}} {
		large := bytes.Clone(src)
		binary.BigEndian.PutUint32(large[16:20], dims[0])
		binary.BigEndian.PutUint32(large[20:24], dims[1])
		binary.BigEndian.PutUint32(large[29:33], crc32.ChecksumIEEE(large[12:29]))
		if _, _, err := renderPNGs(ctx, Target{}, bytes.NewReader(large), nil); !errors.Is(err, ErrTooLarge) {
			t.Fatal(dims, err)
		}
	}
	s, r, _, _ := fixture(t)
	r.file = File{ID: identity.New(), Purpose: Files, Size: maxImageBytes + 1}
	if _, err := s.RenderImage(ctx, r.file.ID, Target{}, nil, func(context.Context, string, io.Reader) (File, error) { t.Fatal("unexpected save"); return File{}, nil }); !errors.Is(err, ErrTooLarge) {
		t.Fatal(err)
	}
	canceled, stop := context.WithCancel(ctx)
	stop()
	if _, _, err := renderPNGs(canceled, Target{}, bytes.NewReader(src), nil); !errors.Is(err, context.Canceled) {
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
		info, _, err := renderPNGs(t.Context(), Target{}, bytes.NewReader(src), nil)
		if err != nil || info.Format != format || info.Width != info.Small.Width || info.Height != info.Preview.Height || info.Crop != (ImageCrop{Width: info.Width, Height: info.Height}) {
			t.Fatal(format, info, err)
		}
	}
}

func animatedFixture(t *testing.T, frames int) []byte {
	t.Helper()
	palette := color.Palette{color.RGBA{R: 255, A: 255}, color.RGBA{B: 255, A: 255}}
	animation := gif.GIF{Config: image.Config{Width: 3, Height: 2, ColorModel: palette}}
	for i := 0; i < frames; i++ {
		raster := image.NewPaletted(image.Rect(0, 0, 3, 2), palette)
		if i > 0 {
			raster.SetColorIndex(1, 1, 1)
		}
		animation.Image = append(animation.Image, raster)
		animation.Delay = append(animation.Delay, 2)
	}
	var encoded bytes.Buffer
	if err := gif.EncodeAll(&encoded, &animation); err != nil {
		t.Fatal(err)
	}
	return encoded.Bytes()
}

func TestImageGIFValidatesAllFramesAndPreviewsFirst(t *testing.T) {
	ctx := t.Context()
	raw := animatedFixture(t, 2)
	for _, data := range [][]byte{animatedFixture(t, 1), raw} {
		info, variants, err := renderPNGs(ctx, Target{}, bytes.NewReader(data), nil)
		if err != nil || info.Format != "gif" || info.Width != 3 || info.Height != 2 {
			t.Fatalf("GIF render: %+v %v", info, err)
		}
		for _, variant := range variants {
			preview, err := png.Decode(bytes.NewReader(variant))
			if err != nil || preview.Bounds() != image.Rect(0, 0, 3, 2) || color.RGBAModel.Convert(preview.At(1, 1)) != (color.RGBA{R: 255, A: 255}) {
				t.Fatalf("expected a static PNG of the first frame: %v", err)
			}
		}
	}
	// The first frame remains valid. A bad second frame must reject the upload.
	bad := bytes.Clone(raw)
	descriptor := []byte{0x2c, 0, 0, 0, 0, 3, 0, 2, 0, 0}
	second := bytes.LastIndex(bad, descriptor)
	if second <= bytes.Index(bad, descriptor) {
		t.Fatal("missing second image descriptor")
	}
	bad[second+10] = 9 // invalid LZW code size
	// Preserve the header and global palette so the malformed data gets
	// past header validation and reaches the block reader.
	text := append(bytes.Clone(raw[:19]), "This is only text"...)
	for _, data := range [][]byte{bad, raw[:len(raw)-1], text} {
		if _, _, err := renderPNGs(ctx, Target{}, bytes.NewReader(data), nil); !errors.Is(err, ErrInvalid) {
			t.Errorf("incomplete or damaged GIF accepted: %v", err)
		}
	}
}

func TestImageGIFOffsetAndLocalPalette(t *testing.T) {
	frame := image.NewPaletted(image.Rect(2, 1, 4, 3), color.Palette{color.White, color.Black})
	animation := gif.GIF{Config: image.Config{Width: 6, Height: 4}, Image: []*image.Paletted{frame}, Delay: []int{0}}
	var buf bytes.Buffer
	if err := gif.EncodeAll(&buf, &animation); err != nil {
		t.Fatal(err)
	}
	info, variants, err := renderPNGs(t.Context(), Target{}, bytes.NewReader(buf.Bytes()), nil)
	if err != nil || info.Width != 6 || info.Height != 4 {
		t.Fatal(info, err)
	}
	preview, err := png.Decode(bytes.NewReader(variants[0]))
	if err != nil {
		t.Fatal(err)
	}
	_, _, _, outside := preview.At(0, 0).RGBA()
	_, _, _, inside := preview.At(2, 1).RGBA()
	if outside != 0 || inside != 0xffff {
		t.Fatalf("wrong first-frame offset: outside=%d, inside=%d", outside, inside)
	}
}

func TestImageGIFBoundsBeforeDecoding(t *testing.T) {
	large := animatedFixture(t, 2)
	// Replace the logical dimensions and both frame dimensions. The
	// aggregate limit must reject this before decoding either frame.
	dims := []byte{0xa0, 0x0f, 0xc4, 0x09} // 4000 x 2500
	copy(large[6:10], dims)
	large = bytes.ReplaceAll(large, []byte{0x2c, 0, 0, 0, 0, 3, 0, 2, 0}, append([]byte{0x2c, 0, 0, 0, 0}, dims...))
	for _, data := range [][]byte{large, animatedFixture(t, 257)} {
		if _, _, err := renderPNGs(t.Context(), Target{}, bytes.NewReader(data), nil); !errors.Is(err, ErrTooLarge) {
			t.Errorf("GIF beyond decode limits: %v", err)
		}
	}
}

type imageClaims struct {
	Claims
	reservations []Upload
}

func (c *imageClaims) CheckTarget(context.Context, access.Principal, Target) (bool, error) {
	return true, nil
}

func (c *imageClaims) ReserveUpload(_ context.Context, _ access.Principal, u Upload) error {
	c.reservations = append(c.reservations, u)
	return nil
}

func (c *imageClaims) Attachment(_ context.Context, _ access.Principal, id string) (Attachment, Target, error) {
	first := c.reservations[0]
	return Attachment{ID: id, Name: first.Name}, first.Target, nil
}

func (c *imageClaims) FinishUpload(context.Context, access.Principal, Upload) error { return nil }
func (c *imageClaims) SetImage(context.Context, access.Principal, ImageValue) error { return nil }

type imageTransfers struct {
	Driver
	downloads atomic.Int32
}

func (d *imageTransfers) Get(ctx context.Context, config Config, key, path string, size int64) (string, error) {
	d.downloads.Add(1)
	return d.Driver.Get(ctx, config, key, path, size)
}

func TestImageUploadFormat(t *testing.T) {
	var encoded bytes.Buffer
	if err := png.Encode(&encoded, image.NewGray(image.Rect(0, 0, 3, 2))); err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	picture := encoded.Bytes()
	animation := animatedFixture(t, 2)
	for _, tc := range []struct {
		field, name string
		src         []byte
		valid       bool
	}{
		{"photo", "sample", picture, true},
		{"photo", "sample.PNG", picture, true},
		{"photo", "sample.gif", animation, true},
		{"photo", "sample.jpg", picture, false},
		{"photo", "sample.JPEG", picture, false},
		{"photo", "sample.GIF", picture, false},
		{"photo", "sample.WebP", picture, false},
		{"photo", "sample.png", animation, false},
		{"photo", "sample.gif", []byte("plain text"), false},
		{AvatarField, "sample.jpg", picture, true},
		{AvatarField, "sample.gif", animation, false},
	} {
		s, repo, driver, _ := fixture(t)
		transfers := &imageTransfers{Driver: driver}
		s.driver = transfers
		c := &imageClaims{}
		a := Attachments{Files: s, Claims: c}
		out, err := a.Stage(ctx, access.Principal{}, Target{Field: tc.field, Name: tc.name}, bytes.NewReader(tc.src))
		if tc.valid {
			if err != nil || len(c.reservations) != 3 || out.Value == nil {
				t.Errorf("%s %s: missing variants: %v", tc.field, tc.name, err)
				continue
			}
			for _, dir := range repo.dirs {
				got, err := os.ReadFile(filepath.Join(dir, Files, "_staged", out.ID))
				if err != nil || !bytes.Equal(got, tc.src) {
					t.Fatalf("original changed: %v", err)
				}
			}
		} else if !errors.Is(err, ErrInvalid) {
			t.Errorf("%s %s: invalid input accepted (%v)", tc.field, tc.name, err)
		}
		if tc.field == AvatarField {
			if transfers.downloads.Load() != 1 {
				t.Errorf("profile avatar should still use verified download")
			}
			continue
		}
		if transfers.downloads.Load() != 0 {
			t.Errorf("%s downloaded the staged original again", tc.name)
		}
		if !tc.valid {
			if len(c.reservations) != 0 || repo.file.ID != "" {
				t.Errorf("%s: invalid input reserved %d files", tc.name, len(c.reservations))
			}
			for _, dir := range repo.dirs {
				if entries, err := os.ReadDir(dir); err != nil || len(entries) != 0 {
					t.Errorf("%s: storage touched for invalid input: %v %v", tc.name, entries, err)
				}
			}
		}
	}
}
