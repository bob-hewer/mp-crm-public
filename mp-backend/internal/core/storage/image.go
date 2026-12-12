package storage

import (
	"bytes"
	"context"
	"image"
	_ "image/jpeg"
	"image/png"
	"io"

	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp"

	"mpcrm/internal/core/records/identity"
)

const (
	maxImageBytes  = 32 << 20
	maxImageSide   = 8192
	maxImagePixels = 16_000_000
)

// Limit simultaneously decoded rasters across all storage connections.
// No renderer holds a slot while waiting on remote transfers.
var renderSlots = make(chan struct{}, 2)

// ImageCrop is in original raster pixels from the top left. The saved
// rectangle can be reused regardless of the editor's viewport dimensions.
type ImageCrop struct {
	X      int `json:"x"`
	Y      int `json:"y"`
	Width  int `json:"width"`
	Height int `json:"height"`
}

type ImageVariant struct {
	ID     string `json:"id"`
	Width  int    `json:"width"`
	Height int    `json:"height"`
}

type ImageInfo struct {
	Format  string       `json:"format"`
	Width   int          `json:"width"`
	Height  int          `json:"height"`
	Crop    ImageCrop    `json:"crop"`
	Small   ImageVariant `json:"small"`
	Preview ImageVariant `json:"preview"`
}

// RenderImage consumes an authorized immutable original. The caller stages
// both PNGs and publishes their IDs with the crop in one binding transaction.
// A failed second stage leaves the first file under normal staging expiry.
func (s *Service) RenderImage(ctx context.Context, originalID string, crop *ImageCrop, save func(context.Context, string, io.Reader) (File, error)) (ImageInfo, error) {
	if !identity.Valid(originalID) || save == nil {
		return ImageInfo{}, ErrInvalid
	}
	if err := ctx.Err(); err != nil {
		return ImageInfo{}, err
	}
	original, err := s.repo.GetFile(ctx, originalID)
	if err != nil {
		return ImageInfo{}, err
	}
	if original.Purpose != Files || original.ID != originalID {
		return ImageInfo{}, ErrNotFound
	}
	if original.Size > maxImageBytes {
		return ImageInfo{}, ErrTooLarge
	}
	body, err := s.downloadFile(ctx, original)
	if err != nil {
		return ImageInfo{}, err
	}
	defer body.Close()
	// The download is already verified and privately staged. Rewind that
	// file between header and raster decoding instead of buffering the input.
	info, variants, err := renderPNGs(ctx, body, crop)
	if err != nil {
		return ImageInfo{}, err
	}
	for i, variant := range []struct {
		name string
		out  *ImageVariant
	}{{"small", &info.Small}, {"preview", &info.Preview}} {
		if err := ctx.Err(); err != nil {
			return ImageInfo{}, err
		}
		file, err := save(ctx, variant.name, bytes.NewReader(variants[i]))
		if err != nil {
			return ImageInfo{}, err
		}
		if file.Purpose != Files || !identity.Valid(file.ID) || file.ID == originalID || file.ID == info.Small.ID {
			return ImageInfo{}, ErrInvalid
		}
		variant.out.ID = file.ID
	}
	return info, nil
}

func renderPNGs(ctx context.Context, src io.ReadSeeker, crop *ImageCrop) (ImageInfo, [2][]byte, error) {
	var info ImageInfo
	var data [2][]byte
	select {
	case <-ctx.Done():
		return info, data, ctx.Err()
	case renderSlots <- struct{}{}:
		defer func() { <-renderSlots }()
	}
	header, format, err := image.DecodeConfig(cancelReader{ctx, src})
	if ctx.Err() != nil {
		return info, data, ctx.Err()
	}
	if err != nil || format != "jpeg" && format != "png" && format != "webp" || header.Width <= 0 || header.Height <= 0 {
		return info, data, ErrInvalid
	}
	if header.Width > maxImageSide || header.Height > maxImageSide || header.Width*header.Height > maxImagePixels {
		return info, data, ErrTooLarge
	}
	area := ImageCrop{Width: header.Width, Height: header.Height}
	if crop != nil {
		area = *crop
	}
	// Subtract only after checking the origins to avoid coordinate overflow.
	if area.X < 0 || area.Y < 0 || area.Width <= 0 || area.Height <= 0 || area.Width > header.Width-area.X || area.Height > header.Height-area.Y {
		return info, data, ErrInvalid
	}
	if _, err := src.Seek(0, io.SeekStart); err != nil {
		return info, data, ErrLocalStaging
	}
	decoded, kind, err := image.Decode(cancelReader{ctx, src})
	if ctx.Err() != nil {
		return info, data, ctx.Err()
	}
	if err != nil || kind != format || decoded.Bounds() != image.Rect(0, 0, header.Width, header.Height) {
		return info, data, ErrInvalid
	}
	info = ImageInfo{Format: format, Width: header.Width, Height: header.Height, Crop: area}
	rectangle := image.Rect(area.X, area.Y, area.X+area.Width, area.Y+area.Height)
	for i, size := range []int{128, 512} {
		if err := ctx.Err(); err != nil {
			return info, data, err
		}
		longest := max(area.Width, area.Height)
		target := min(size, longest)
		scale := func(n int) int { return max(1, (n*target+longest/2)/longest) }
		variant := ImageVariant{Width: scale(area.Width), Height: scale(area.Height)}
		dst := image.NewNRGBA(image.Rect(0, 0, variant.Width, variant.Height))
		draw.BiLinear.Scale(dst, dst.Bounds(), decoded, rectangle, draw.Src, nil)
		var buf bytes.Buffer
		if err := png.Encode(&buf, dst); err != nil {
			return info, data, err
		}
		data[i] = buf.Bytes()
		if i == 0 {
			info.Small = variant
		} else {
			info.Preview = variant
		}
	}
	return info, data, nil
}
