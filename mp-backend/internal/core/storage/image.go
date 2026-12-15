package storage

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"image"
	"image/gif"
	_ "image/jpeg"
	"image/png"
	"io"
	"os"
	"path"
	"strings"

	"golang.org/x/image/draw"
	_ "golang.org/x/image/webp"

	"mpcrm/internal/core/fieldtypes"
	"mpcrm/internal/core/records/identity"
)

const (
	maxImageBytes  = 32 << 20
	maxImageSide   = 8192
	maxImagePixels = 16_000_000
	maxGIFFrames   = 256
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

type ImageVariant = fieldtypes.ImageVariant

type ImageInfo struct {
	Format  string       `json:"format"`
	Width   int          `json:"width"`
	Height  int          `json:"height"`
	Crop    ImageCrop    `json:"crop"`
	Small   ImageVariant `json:"small"`
	Preview ImageVariant `json:"preview"`
}

type renderedImage struct {
	info     ImageInfo
	variants [2][]byte
}

func (r *renderedImage) prepare(ctx context.Context, target Target, path string) error {
	src, err := os.Open(path)
	if err != nil {
		return ErrLocalStaging
	}
	defer src.Close()
	r.info, r.variants, err = renderPNGs(ctx, target, src, nil)
	return err
}

// RenderUploadImage uses the same raster checks and renderer as an ordinary
// upload, before an imported original is readable. With no save callback the
// caller only validates the original, crop and resulting rendition sizes.
func (s *Service) RenderUploadImage(ctx context.Context, target Target, data []byte, crop ImageCrop, originalID string, save func(context.Context, string, io.Reader) (File, error)) (ImageInfo, error) {
	if int64(len(data)) > min(s.UploadLimit(), maxImageBytes) {
		return ImageInfo{}, ErrTooLarge
	}
	var r renderedImage
	var err error
	r.info, r.variants, err = renderPNGs(ctx, target, bytes.NewReader(data), &crop)
	if err != nil {
		return ImageInfo{}, err
	}
	for _, variant := range r.variants {
		if int64(len(variant)) > s.UploadLimit() {
			return ImageInfo{}, ErrTooLarge
		}
	}
	if save == nil {
		return r.info, nil
	}
	if !identity.Valid(originalID) {
		return ImageInfo{}, ErrInvalid
	}
	return r.save(ctx, originalID, save)
}

// RenderImage consumes an authorized immutable original. The caller stages
// both PNGs and publishes their IDs with the crop in one binding transaction.
// A failed second stage leaves the first file under normal staging expiry.
func (s *Service) RenderImage(ctx context.Context, originalID string, target Target, crop *ImageCrop, save func(context.Context, string, io.Reader) (File, error)) (ImageInfo, error) {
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
	var rendered renderedImage
	rendered.info, rendered.variants, err = renderPNGs(ctx, target, body, crop)
	if err != nil {
		return ImageInfo{}, err
	}
	return rendered.save(ctx, originalID, save)
}

func (r renderedImage) save(ctx context.Context, originalID string, save func(context.Context, string, io.Reader) (File, error)) (ImageInfo, error) {
	info := r.info
	for i, variant := range []struct {
		name string
		out  *ImageVariant
	}{{"small", &info.Small}, {"preview", &info.Preview}} {
		if err := ctx.Err(); err != nil {
			return ImageInfo{}, err
		}
		file, err := save(ctx, variant.name, bytes.NewReader(r.variants[i]))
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

func renderPNGs(ctx context.Context, target Target, src io.ReadSeeker, crop *ImageCrop) (ImageInfo, [2][]byte, error) {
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
	if err != nil || !imageFormatAllowed(target, format) || header.Width <= 0 || header.Height <= 0 {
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
	var decoded image.Image
	kind := format
	if format == "gif" {
		decoded, err = decodeGIF(ctx, src)
	} else {
		decoded, kind, err = image.Decode(cancelReader{ctx, src})
	}
	if ctx.Err() != nil {
		return info, data, ctx.Err()
	}
	if err == ErrTooLarge || err == ErrLocalStaging {
		return info, data, err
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

// A recognized suffix declares a format. Extensionless files still need
// a valid raster. Profile avatars keep their existing set of formats.
func imageFormatAllowed(target Target, format string) bool {
	if target.Field == AvatarField {
		return format == "jpeg" || format == "png" || format == "webp"
	}
	switch ext := strings.ToLower(path.Ext(target.Name)); ext {
	case ".jpg", ".jpeg":
		return format == "jpeg"
	case ".png", ".webp", ".gif":
		return format == ext[1:]
	default:
		return format == "jpeg" || format == "png" || format == "webp" || format == "gif"
	}
}

func decodeGIF(ctx context.Context, src io.ReadSeeker) (image.Image, error) {
	// DecodeAll validates every frame but keeps them all in memory. Bound
	// the frame descriptors on this same immutable file before allocating.
	if err := checkGIFBounds(cancelReader{ctx, src}); err != nil {
		return nil, err
	}
	if _, err := src.Seek(0, io.SeekStart); err != nil {
		return nil, ErrLocalStaging
	}
	animation, err := gif.DecodeAll(cancelReader{ctx, src})
	if err != nil {
		return nil, ErrInvalid
	}
	first := animation.Image[0]
	bounds := image.Rect(0, 0, animation.Config.Width, animation.Config.Height)
	if first.Bounds() == bounds {
		return first, nil
	}
	// A frame can occupy just part of the original canvas. Preserve the
	// offset so crop coordinates refer to the same pixels as in the editor.
	canvas := image.NewNRGBA(bounds)
	draw.Draw(canvas, first.Bounds(), first, first.Bounds().Min, draw.Src)
	return canvas, nil
}

// Walk GIF descriptors and skip length-prefixed data blocks, including
// application extensions. gif.DecodeAll owns palette and LZW validation.
func checkGIFBounds(src io.Reader) error {
	r := bufio.NewReader(src)
	skipPalette := func(flags byte) bool {
		if flags&0x80 == 0 {
			return true
		}
		_, err := r.Discard(3 << (1 + (flags & 7)))
		return err == nil
	}
	var header [13]byte
	if _, err := io.ReadFull(r, header[:]); err != nil || !skipPalette(header[10]) {
		return ErrInvalid
	}
	frames, remaining := 0, maxImagePixels
	for {
		block, err := r.ReadByte()
		if err != nil {
			return ErrInvalid
		}
		switch block {
		case 0x3b: // trailer
			if _, err := r.ReadByte(); err != io.EOF || frames == 0 {
				return ErrInvalid
			}
			return nil
		case 0x21: // extension
			label, err := r.ReadByte()
			if err != nil {
				return ErrInvalid
			}
			// The standard decoder reads a fixed-size plain text header
			// and a separate application header before their data blocks.
			if label == 0x01 || label == 0xff {
				n, err := r.ReadByte()
				if err != nil || n == 0 || label == 0x01 && n != 12 {
					return ErrInvalid
				}
				if _, err := r.Discard(int(n)); err != nil {
					return ErrInvalid
				}
			}
		case 0x2c: // image descriptor
			var frame [9]byte
			if _, err := io.ReadFull(r, frame[:]); err != nil {
				return ErrInvalid
			}
			width, height := int(binary.LittleEndian.Uint16(frame[4:6])), int(binary.LittleEndian.Uint16(frame[6:8]))
			if width == 0 || height == 0 {
				return ErrInvalid
			}
			frames++
			if frames > maxGIFFrames || width > remaining/height {
				return ErrTooLarge
			}
			remaining -= width * height
			if !skipPalette(frame[8]) {
				return ErrInvalid
			}
			if _, err := r.ReadByte(); err != nil { // LZW minimum code size
				return ErrInvalid
			}
		default:
			return ErrInvalid
		}
		for {
			n, err := r.ReadByte()
			if err != nil {
				return ErrInvalid
			}
			if n == 0 {
				break
			}
			if _, err := r.Discard(int(n)); err != nil {
				return ErrInvalid
			}
		}
	}
}
